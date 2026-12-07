import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { withNativeRecoveryLock } from "@bthwani/recovery-lock";
import { claimStoreRegistration, currentStoreRegistration, openStoreRegistrationRecovery, settleStoreRegistration } from "./store-registration-recovery.ts";

const signature = JSON.stringify(["merchant-a", "sanaa:DIRECT", "food", "Store", 15, 44, 2, "terms-v1"]);
const signal = () => new AbortController().signal;
function fixture() {
  const storage = new Map();
  const port = {
    read: async key => storage.get(key) ?? null,
    write: async (key, raw) => { storage.set(key, raw); },
    lock: (key, action) => withNativeRecoveryLock("android", key, undefined, action),
    digest: async value => createHash("sha256").update(value).digest("hex"), randomUUID,
  };
  return { storage, port, open: () => openStoreRegistrationRecovery(port, "merchant-a") };
}

test("existing actor namespace and exact fingerprints survive unknown results and scope changes", async () => {
  const { storage, port, open } = fixture();
  const opened = await open();
  assert.equal(opened.key, "bthwani.merchant.store-registration.pending.v1." + await port.digest("merchant-a"));
  const pending = { fingerprint: await port.digest(signature), operationId: randomUUID() };
  const raw = JSON.stringify(pending);
  storage.set(opened.key, raw);
  const restored = await open();
  assert.deepEqual(await claimStoreRegistration(port, restored, signature, signal()), { status: "claimed", pending });
  assert.equal(storage.get(opened.key), raw);
  assert.equal((await claimStoreRegistration(port, restored, "different", signal())).status, "mismatch");
  assert.equal((await openStoreRegistrationRecovery(port, "merchant-b")).record, null);
  assert.doesNotMatch(raw, /Store|merchant-a|sanaa/);
});

test("lost or corrupted storage write cannot admit a new registration", async () => {
  for (const corrupt of [false, true]) {
    const { port, storage, open } = fixture();
    const opened = await open();
    port.write = async (key, raw) => { if (corrupt) storage.set(key, JSON.stringify({ ...JSON.parse(raw), operationId: randomUUID() })); };
    await assert.rejects(claimStoreRegistration(port, opened, signature, signal()), /UNCONFIRMED/);
  }
});

test("claim and receipt checks reject changed generations without replacing the original", async () => {
  const { port, storage, open } = fixture();
  const opened = await open();
  const read = port.read;
  const other = JSON.stringify({ fingerprint: await port.digest("other"), operationId: randomUUID() });
  let changed = false;
  port.read = async key => { const raw = await read(key); if (!changed) { changed = true; storage.set(key, other); } return raw; };
  assert.equal((await claimStoreRegistration(port, opened, signature, signal())).status, "changed");
  assert.equal(storage.get(opened.key), other);
  assert.equal(await currentStoreRegistration(port, opened, signal()), false);
});

test("lost acknowledgement and cancellation retain operation; terminal settlement needs readback", async () => {
  const { port, storage, open } = fixture();
  const opened = await open();
  const write = port.write;
  port.write = async (key, raw) => { await write(key, raw); throw Error("lost acknowledgement"); };
  await assert.rejects(claimStoreRegistration(port, opened, signature, signal()), /lost acknowledgement/);
  const retained = storage.get(opened.key);
  port.write = async () => {};
  const replay = await claimStoreRegistration(port, await open(), signature, signal());
  assert.equal(replay.pending.operationId, JSON.parse(retained).operationId);
  await assert.rejects(settleStoreRegistration(port, opened.key, replay.pending), /UNCONFIRMED/);
  assert.equal(storage.get(opened.key), retained);
  port.write = write;
  const settled = await settleStoreRegistration(port, opened.key, replay.pending);
  assert.equal(settled.settled, true);
  assert.deepEqual(await settleStoreRegistration(port, opened.key, replay.pending), settled);
  const abort = new AbortController();
  port.write = async (key, raw) => { await write(key, raw); abort.abort(); };
  await assert.rejects(claimStoreRegistration(port, await open(), signature, abort.signal), {name: "AbortError"});
  assert.notEqual((await open()).record.operationId, replay.pending.operationId);
  await assert.rejects(settleStoreRegistration(port, opened.key, replay.pending), /GENERATION_CHANGED/);
});

test("concurrent forms claim a single generation; stale form cannot clear it", async () => {
  const { port, open } = fixture();
  const first = await open(), second = await open();
  const results = await Promise.all([claimStoreRegistration(port, first, signature, signal()), claimStoreRegistration(port, second, signature, signal())]);
  assert.deepEqual(results.map(r => r.status).sort(), ["changed", "claimed"]);
  const pending = results.find(r => r.status === "claimed").pending;
  assert.equal(await currentStoreRegistration(port, await open(), signal()), true);
  await settleStoreRegistration(port, first.key, pending);
  assert.equal(await currentStoreRegistration(port, first, signal()), false);
});

test("bad actor, digest, stored metadata and pre-aborted claim fail closed", async () => {
  const { storage, port, open } = fixture();
  const opened = await open();
  await assert.rejects(openStoreRegistrationRecovery(port, "actor\n"), /INVALID/);
  await assert.rejects(openStoreRegistrationRecovery({...port, digest: async () => 7}, "merchant-a"), /INVALID/);
  const abort = new AbortController(); abort.abort();
  await assert.rejects(claimStoreRegistration(port, opened, signature, abort.signal), {name: "AbortError"});
  assert.equal(storage.size, 0);
  storage.set(opened.key, "{}");
  await assert.rejects(open(), /recovery/i);
});

test("registration locks the initiating generation before hashing and never invokes accessors", async () => {
  const { storage, port, open } = fixture();
  const a = await open(), b = await openStoreRegistrationRecovery(port, "merchant-b");
  const mutable = { ...a };
  const digest = port.digest;
  let release;
  port.digest = () => new Promise(resolve => { release = resolve; });
  const work = claimStoreRegistration(port, mutable, signature, signal());
  mutable.key = b.key;
  release(await digest(signature));
  const result = await work;
  assert.equal(result.status, "claimed");
  assert.ok(Object.isFrozen(result.pending));
  assert.equal(storage.has(a.key), true);
  assert.equal(storage.has(b.key), false);
  port.digest = digest;
  let getters = 0;
  const bad = { ...b, get key() { getters++; return b.key; } };
  await assert.rejects(claimStoreRegistration(port, bad, signature, signal()), /INVALID/);
  await assert.rejects(currentStoreRegistration(port, bad, signal()), /INVALID/);
  assert.equal(getters, 0);
  const forged = { ...result.pending, get fingerprint() { getters++; return result.pending.fingerprint; } };
  await assert.rejects(settleStoreRegistration(port, a.key, forged), /metadata/);
  assert.equal(getters, 0);
  assert.equal(JSON.parse(storage.get(a.key)).settled, undefined);
});

test("registration claims and observations require a live caller through final durable readback", async () => {
  for (const mode of ["new", "replay", "mismatch", "current", "changed"]) {
    const { port, storage, open } = fixture();
    const initial = await open();
    const pending = { fingerprint: await port.digest(signature), operationId: randomUUID() };
    if (mode !== "new") storage.set(initial.key, JSON.stringify(pending));
    const opened = mode === "changed" ? initial : await open();
    const abort = new AbortController();
    const finalRead = mode === "new" ? 4 : mode === "mismatch" || mode === "changed" ? 2 : 3;
    const read = port.read;
    let reads = 0;
    port.read = async key => {
      const raw = await read(key);
      if (++reads === finalRead) abort.abort();
      return raw;
    };
    const operation = mode === "current" || mode === "changed"
      ? currentStoreRegistration(port, opened, abort.signal)
      : claimStoreRegistration(port, opened, mode === "mismatch" ? "different" : signature, abort.signal);
    await assert.rejects(operation, { name: "AbortError" }, mode);
    assert.equal(reads, finalRead, mode);
    const retained = JSON.parse(storage.get(initial.key));
    assert.equal(retained.fingerprint, pending.fingerprint);
    assert.equal(retained.settled, undefined);
    if (mode !== "new") assert.equal(retained.operationId, pending.operationId);
  }
});
