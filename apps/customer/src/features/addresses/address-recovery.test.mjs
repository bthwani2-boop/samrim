import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { DshPublicError, saveCustomerAddress, settleDshOwnerRefusal } from "@bthwani/dsh";
import { createAddressRecovery } from "./address-recovery.ts";

const actor = "customer-a", id = "addr-00000000000000000000000000000001", otherId = "addr-00000000000000000000000000000002";
const change = { cityId: "sanaa", label: "Synthetic home", details: "Private fixture", latitude: 15.3694, longitude: 44.191, expectedVersion: 0 };
const signal = () => new AbortController().signal;
const expiresAt = () => Date.now() + 120000;
const command = (c = change, addressId = id) => ({ id: addressId, change: c });
const address = (c = change, addressId = id) => {
  const { expectedVersion, ...fields } = c;
  return { id: addressId, ...fields, version: expectedVersion + 1 };
};

function fixture(reject = async () => assert.fail("missing refusal fixture")) {
  const storage = new Map(), records = new Map(), calls = [], locks = new Map();
  let mode = "lost", badStorage = false, badRemove = false, expiry = false, serial = 0;
  const port = {
    read: async k => storage.get(k) ?? null,
    write: async (k, v) => { if (!badStorage) storage.set(k, v); },
    remove: async k => { if (!badRemove) storage.delete(k); },
    lock: async (key, run, lifetime) => {
      const result = (locks.get(key) ?? Promise.resolve()).then(() => { lifetime.throwIfAborted(); return run(); });
      locks.set(key, result.then(() => undefined, () => undefined));
      return result;
    },
    digest: async v => createHash("sha256").update(v).digest("hex"),
    randomUUID: () => `00000000-0000-4000-8000-${String(++serial).padStart(12, "0")}`,
  };
  const key = (a, i) => JSON.stringify([a, i]);
  const owner = {
    read: async (a, i) => {
      calls.push(["GET", a, i]);
      const current = records.get(key(a, i));
      const expiryTime = expiry ? 1 : expiresAt();
      return current ? { kind: "found", address: current, expiresAt: expiryTime } : { kind: "missing", expiresAt: expiryTime };
    },
    write: async (a, i, c, lifetime) => {
      calls.push(["PUT", a, i, c]);
      const marker = [...storage.values()].find(raw => JSON.parse(raw).id === i);
      assert.ok(marker, "generation must be durable before dispatch");
      assert.ok(!marker.includes("Private fixture") && !marker.includes("Synthetic home") && !marker.includes("15.3694") && !marker.includes("44.191"));
      if (mode === "lost") throw Error("connection lost before known effect");
      if (mode === "rejected") return reject(a, i, c, lifetime);
      const existing = records.get(key(a, i));
      const proposed = address(c, i);
      if (existing && existing.version !== c.expectedVersion) {
        if (JSON.stringify(existing) !== JSON.stringify(proposed)) throw new DshPublicError(409, "ADDRESS_VERSION_CONFLICT");
      } else if (!existing && c.expectedVersion !== 0) throw new DshPublicError(409, "ADDRESS_VERSION_CONFLICT");
      records.set(key(a, i), proposed);
      if (mode === "committed-lost") throw Error("response lost after owner effect");
      return { actorId: a, address: proposed, replay: !!existing };
    },
  };
  return { port, owner, storage, calls, records, key,
    setMode: v => { mode = v; }, failWrite: () => { badStorage = true; },
    failRemove: () => { badRemove = true; }, expire: () => { expiry = true; } };
}
const writes = f => f.calls.filter(c => c[0] === "PUT");

test("unknown creation survives fresh controller, checks owner and admits only the original input", async () => {
  const f = fixture();
  const first = createAddressRecovery(f.port, f.owner);
  assert.deepEqual(await first(actor, command(), signal()), { kind: "unknown" });
  assert.equal(f.storage.size, 1);
  const [key, raw] = [...f.storage.entries()][0];
  assert.match(key, /^bthwani\.customer\.address-attempt\.v1\.[a-f0-9]{64}$/);
  assert.deepEqual(Object.keys(JSON.parse(raw)), ["id", "expectedVersion", "nonce", "fingerprint"]);
  const resumed = createAddressRecovery(f.port, f.owner);
  const recovery = await resumed(actor, undefined, signal());
  assert.equal(recovery.kind, "retry");
  assert.deepEqual(recovery.scope, { id, expectedVersion: 0 });
  for (const changed of [command({ ...change, latitude: 15.5 }), command({ ...change, details: "Different" }), command(change, otherId)]) {
    assert.deepEqual(await resumed(actor, changed, signal()), { kind: "mismatch" });
    assert.equal(f.storage.get(key), raw);
  }
  assert.equal(writes(f).length, 1);
  f.setMode("ok");
  assert.equal((await resumed(actor, command(), signal())).kind, "confirmed");
  assert.equal(writes(f).length, 2);
  assert.equal(f.records.size, 1);
  assert.equal(f.storage.size, 0);
});

test("lost committed response resolves original generation by owner readback, never reissues", async () => {
  const f = fixture();
  f.setMode("committed-lost");
  assert.equal((await createAddressRecovery(f.port, f.owner)(actor, command(), signal())).kind, "unknown");
  const resumed = createAddressRecovery(f.port, f.owner);
  assert.equal((await resumed(actor, undefined, signal())).kind, "confirmed");
  assert.equal(writes(f).length, 1);
  assert.equal(f.storage.size, 0);
  assert.deepEqual(f.records.get(f.key(actor, id)), address());
});

test("different actor and later version never confirm another effect", async () => {
  const f = fixture();
  const recover = createAddressRecovery(f.port, f.owner);
  assert.equal((await recover(actor, command(), signal())).kind, "unknown");
  assert.deepEqual(await recover("customer-b", undefined, signal()), { kind: "no-attempt" });
  assert.equal(f.storage.size, 1);
  f.records.set(f.key(actor, id), address({ ...change, expectedVersion: 1, label: "Changed" }));
  const outcome = await recover(actor, undefined, signal());
  assert.equal(outcome.kind, "conflict");
  assert.equal(outcome.address.version, 2);
  assert.equal(f.storage.size, 0);
  assert.equal(writes(f).length, 1);
});

test("first definitive rejection releases only that generation; unknown predecessor remains recoverable", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ error: "CITY_UNAVAILABLE" }, { status: 404, headers: { "Cache-Control": "no-store" } }));
  const f = fixture(async (a, i, c, lifetime) => {
    try { return await saveCustomerAddress("http://127.0.0.1:3212", Buffer.alloc(32, 14).toString("base64url"), a, i, c, lifetime); }
    catch (cause) { throw settleDshOwnerRefusal(cause, expiresAt()) ?? cause; }
  }), recover = createAddressRecovery(f.port, f.owner);
  f.setMode("rejected");
  assert.deepEqual(await recover(actor, command(), signal()), { kind: "rejected", status: 404 });
  assert.equal(f.storage.size, 0);
  f.setMode("lost");
  assert.equal((await recover(actor, command(), signal())).kind, "unknown");
  const before = new Map(f.storage);
  f.setMode("rejected");
  assert.equal((await recover(actor, command(), signal())).kind, "unknown");
  assert.deepEqual(f.storage, before);
});

test("concurrent conflicting operations do not overwrite unresolved marker", async () => {
  const f = fixture(), recover = createAddressRecovery(f.port, f.owner);
  const results = await Promise.all([recover(actor, command(), signal()), recover(actor, command(change, otherId), signal())]);
  assert.deepEqual(results.map(r => r.kind), ["unknown", "mismatch"]);
  assert.equal(writes(f).length, 1);
  assert.equal(f.storage.size, 1);
});

test("lost storage write cannot dispatch; malformed durable metadata cannot read or mutate the owner", async () => {
  const f = fixture(), recover = createAddressRecovery(f.port, f.owner);
  f.failWrite();
  assert.equal((await recover(actor, command(), signal())).kind, "unavailable");
  assert.equal(writes(f).length, 0);
  const key = `bthwani.customer.address-attempt.v1.${await f.port.digest(actor)}`;
  const base = JSON.stringify({ id, expectedVersion: 0, nonce: f.port.randomUUID(), fingerprint: "a".repeat(64) });
  for (const raw of [base.replace('"id":', `"id":"${otherId}","id":`), base.replace('"expectedVersion":0', '"expectedVersion":1e-1000'), `${base}{}`, "null"]) {
    f.storage.set(key, raw);
    const before = f.calls.length;
    assert.equal((await recover(actor, command(), signal())).kind, "unavailable");
    assert.equal(f.calls.length, before);
    assert.equal(f.storage.get(key), raw);
  }
});

test("expired owner evidence and unconfirmed metadata removal cannot settle", async () => {
  const f = fixture(), recover = createAddressRecovery(f.port, f.owner);
  f.setMode("committed-lost");
  assert.equal((await recover(actor, command(), signal())).kind, "unknown");
  f.failRemove();
  assert.equal((await recover(actor, undefined, signal())).kind, "unavailable");
  assert.equal(f.storage.size, 1);
  f.expire();
  assert.equal((await recover(actor, undefined, signal())).kind, "unavailable");
  assert.equal(f.storage.size, 1);
  assert.equal(writes(f).length, 1);
});

test("an interrupted edit retains the original revision and confirms only matching owner content", async () => {
  const f = fixture(), original = address();
  f.records.set(f.key(actor, id), original);
  const edit = { ...change, expectedVersion: 1, label: "Updated synthetic home" };
  f.setMode("committed-lost");
  assert.equal((await createAddressRecovery(f.port, f.owner)(actor, command(edit), signal())).kind, "unknown");
  const result = await createAddressRecovery(f.port, f.owner)(actor, undefined, signal());
  assert.equal(result.kind, "confirmed");
  assert.deepEqual(result.address, address(edit));
  assert.equal(writes(f).length, 1);
  assert.equal(f.storage.size, 0);

  const next = { ...edit, expectedVersion: 2, label: "Another intended edit" };
  f.setMode("lost");
  assert.equal((await createAddressRecovery(f.port, f.owner)(actor, command(next), signal())).kind, "unknown");
  f.records.set(f.key(actor, id), address({ ...next, label: "Different committed edit" }));
  const conflict = await createAddressRecovery(f.port, f.owner)(actor, undefined, signal());
  assert.equal(conflict.kind, "conflict");
  assert.equal(conflict.address.label, "Different committed edit");
  assert.equal(writes(f).length, 2);
  assert.equal(f.storage.size, 0);
});

test("owner regression or misbound readback cannot release or replay an unresolved edit", async () => {
  const f = fixture(), original = address();
  f.records.set(f.key(actor, id), original);
  const edit = { ...change, expectedVersion: 2 };
  const recover = createAddressRecovery(f.port, f.owner);
  assert.equal((await recover(actor, command(edit), signal())).kind, "unknown");
  const before = new Map(f.storage);
  assert.equal((await recover(actor, command(edit), signal())).kind, "unavailable");
  f.records.set(f.key(actor, id), { ...address(edit), id: otherId });
  assert.equal((await recover(actor, command(edit), signal())).kind, "unavailable");
  assert.equal(writes(f).length, 1);
  assert.deepEqual(f.storage, before);
});

test("address recovery carries one family across original-ID readback and retry", async () => {
  const f = fixture();
  const family = "12345678-1234-4234-8234-123456789abc";
  const calls = [];
  const owner = {
    read: async (a, i, s, expected) => { calls.push(["read", expected]); return f.owner.read(a, i, s); },
    write: async (a, i, c, s, expected) => { calls.push(["write", expected]); return f.owner.write(a, i, c, s); },
  };
  const recover = createAddressRecovery(f.port, owner);
  assert.deepEqual(await recover(actor, command(), signal(), family), { kind: "unknown" });
  f.setMode("ok");
  assert.equal((await recover(actor, command(), signal(), family)).kind, "confirmed");
  assert.deepEqual(calls, [["write", family], ["read", family], ["write", family], ["read", family]]);
  assert.equal(f.storage.size, 0);
});

test("an address retry cannot dispatch after absence evidence expires during fingerprinting", async t => {
  const start=Date.parse("2026-12-01T00:00:00Z");
  t.mock.timers.enable({apis:["Date"],now:start});
  let mono=0;
  t.mock.method(performance,"now",()=>mono);
  const f=fixture(), recover=createAddressRecovery(f.port,f.owner);
  assert.equal((await recover(actor,command(),signal())).kind,"unknown");
  const retained=new Map(f.storage);
  let read=false;
  f.owner.read=async()=>{read=true;return {kind:"missing",expiresAt:start+1000};};
  const hash=f.port.digest;
  f.port.digest=async value=>{if(read)mono=1001;return hash(value);};
  f.setMode("ok");
  assert.deepEqual(await recover(actor,command(),signal()),{kind:"unavailable"});
  assert.equal(writes(f).length,1);
  assert.deepEqual(f.storage,retained);
});

test("an expired or unadmitted owner rejection cannot retire a first generation", async () => {
  for (const expiry of [undefined, Date.now() - 1000, Date.now() + 60000]) {
    const f = fixture();
    const recover = createAddressRecovery(f.port, { ...f.owner,
      write: async () => { throw new DshPublicError(404, "CITY_UNAVAILABLE", expiry); },
    });
    assert.deepEqual(await recover(actor, command(), signal()), { kind: "unknown" });
    assert.equal(f.storage.size, 1);
  }
});
