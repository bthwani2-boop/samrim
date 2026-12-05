import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { createCheckoutIntentRecovery } from "./checkout-intent-recovery.ts";

const actor = "customer-a", store = "store-a";
const input = { expectedCartVersion: 4, salesChannel: "DIRECT", recipientPurpose: "SELF", fulfillmentMode: "CUSTOMER_PICKUP" };
const operation = "d67c0837-af05-4df4-8a55-20b1cc20401f";
const otherOperation = "d67c0837-af05-4df4-8a55-20b1cc20402f";
const expiresAt = Date.now() + 120000;
const receipt = (actorId = actor, storeId = store, operationId = operation, cartVersion = 4) => ({
  checkoutId: "checkout-0123456789abcdef0123456789abcdef", operationId, actorId, storeId, cartVersion,
  salesChannel: "DIRECT", recipientPurpose: "SELF", fulfillmentMode: "CUSTOMER_PICKUP", status: "INTENT_RECORDED",
});
const signal = () => new AbortController().signal;
const hash = async value => createHash("sha256").update(value).digest("hex");

function fixture() {
  const saved = new Map(), calls = [], records = new Map(), locks = new Map();
  let generated = 0, failure = false, lost = true;
  const port = {
    read: async key => saved.get(key) ?? null,
    write: async (key, value) => {
      if (failure) throw Error("storage failed");
      saved.set(key, value);
    },
    lock: async (key, lifetime, run) => {
      const result = (locks.get(key) ?? Promise.resolve()).then(() => { lifetime.throwIfAborted(); return run(); });
      locks.set(key, result.then(() => undefined, () => undefined));
      return result;
    },
    digest: hash,
    randomUUID: () => ++generated === 1 ? operation : otherOperation,
  };
  const owner = {
    readCheckoutIntent: async (a, s, op) => {
      calls.push(["GET", a, s, op]);
      const r = records.get(op);
      return r ? { kind: "recorded", receipt: r, expiresAt } : { kind: "not-found", expiresAt };
    },
    recordCheckoutIntent: async (a, s, op, submitted) => {
      calls.push(["POST", a, s, op, submitted]);
      assert.ok([...saved.values()].some(raw => JSON.parse(raw).operationId === op), "durable identity before dispatch");
      if (lost) return { kind: "unknown" };
      const r = receipt(a, s, op, submitted.expectedCartVersion);
      records.set(op, r);
      return { kind: "recorded", receipt: r, expiresAt };
    },
  };
  return { port, owner, saved, calls, records, generated: () => generated, admit: () => { lost = false; },
    failStorage: () => { failure = true; } };
}

test("persist before dispatch, recover across independent controller instances, exact replay only", async () => {
  const f = fixture();
  const first = createCheckoutIntentRecovery(f.port, f.owner);
  assert.deepEqual(await first(actor, store, undefined, signal()), { kind: "no-attempt" });
  assert.deepEqual(await first(actor, store, input, signal()), { kind: "unknown" });
  assert.equal(f.saved.size, 1);
  const [key, raw] = [...f.saved.entries()][0];
  assert.match(key, /^bthwani\.customer\.checkout-attempt\.v1\.[a-f0-9]{64}$/);
  assert.deepEqual(Object.keys(JSON.parse(raw)).sort(), ["fingerprint", "operationId"]);
  assert.equal(JSON.parse(raw).operationId, operation);
  const resumed = createCheckoutIntentRecovery(f.port, f.owner);
  assert.deepEqual(await resumed(actor, store, undefined, signal()), { kind: "not-found", expiresAt });
  for (const changed of [{ ...input, expectedCartVersion: 5 }, { ...input, salesChannel: "MARKETPLACE" },
    { ...input, recipientPurpose: "OTHER", recipientName: "Synthetic recipient", recipientPhone: "+967700000001" }]) {
    assert.deepEqual(await resumed(actor, store, changed, signal()), { kind: "mismatch" });
  }
  assert.equal(f.generated(), 1);
  assert.equal(f.calls.filter(c => c[0] === "POST").length, 1);
  f.admit();
  assert.deepEqual(await resumed(actor, store, input, signal()), { kind: "recorded", receipt: receipt(), expiresAt });
  assert.deepEqual(await resumed(actor, store, input, signal()), { kind: "recorded", receipt: receipt(), expiresAt });
  assert.deepEqual(await resumed(actor, store, undefined, signal()), { kind: "recorded", receipt: receipt(), expiresAt });
  assert.equal(f.calls.filter(c => c[0] === "POST").length, 2);
  assert.ok(f.calls.every(c => c[3] === operation));
  assert.equal(f.saved.get(key), raw);
});

test("concurrent callers serialize and one owner generation survives response loss", async () => {
  const f = fixture();
  f.admit();
  const recover = createCheckoutIntentRecovery(f.port, f.owner);
  const a = recover(actor, store, input, signal());
  const b = recover(actor, store, { ...input }, signal());
  assert.deepEqual(await a, await b);
  assert.equal(f.generated(), 1);
  assert.equal(f.calls.filter(c => c[0] === "POST").length, 1);
  assert.deepEqual(await recover("customer-b", store, undefined, signal()), { kind: "no-attempt" });
  assert.deepEqual(await recover(actor, "store-b", undefined, signal()), { kind: "no-attempt" });
  assert.equal(f.saved.size, 1);
});

test("invalid scope and storage never dispatch or replace an unresolved identity", async () => {
  const f = fixture(), recover = createCheckoutIntentRecovery(f.port, f.owner);
  for (const [a, s, data, lifetime] of [["", store, input, signal()], [actor, "bad/store", input, signal()],
    [actor, store, input, AbortSignal.abort()], [actor, store, { ...input, totalYer: 1 }, signal()]]) {
    assert.deepEqual(await recover(a, s, data, lifetime), { kind: "unavailable" });
  }
  f.failStorage();
  assert.deepEqual(await recover(actor, store, input, signal()), { kind: "unavailable" });
  assert.deepEqual(f.calls, []);
  const key = "bthwani.customer.checkout-attempt.v1." + await hash(JSON.stringify([actor, store]));
  f.saved.set(key, "corrupt");
  assert.deepEqual(await recover(actor, store, input, signal()), { kind: "unavailable" });
  assert.equal(f.saved.get(key), "corrupt");
  f.saved.set(key, JSON.stringify({ fingerprint: "a".repeat(64), operationId: operation, settled: true }));
  assert.deepEqual(await recover(actor, store, input, signal()), { kind: "unavailable" });
  assert.deepEqual(f.calls, []);
  const malformed = createCheckoutIntentRecovery({ ...f.port, digest: async () => "invalid" }, f.owner);
  assert.deepEqual(await malformed(actor, store, input, signal()), { kind: "unavailable" });
  const wrongStorage = createCheckoutIntentRecovery({ ...f.port, read: async () => null, write: async () => {} }, f.owner);
  assert.deepEqual(await wrongStorage(actor, store, input, signal()), { kind: "unavailable" });
  assert.deepEqual(f.calls, []);
});

test("readback of a different selection cannot be treated as the original submission", async () => {
  const f = fixture(), recover = createCheckoutIntentRecovery(f.port, f.owner);
  await recover(actor, store, input, signal());
  f.records.set(operation, receipt(actor, store, operation, 5));
  assert.deepEqual(await recover(actor, store, input, signal()), { kind: "unavailable" });
  assert.equal(f.calls.filter(c => c[0] === "POST").length, 1);
});

test("a selection conflict preserves the original operation for readback", async () => {
  const f = fixture();
  const rejection = { kind: "selection-conflict", code: "CART_VERSION_CONFLICT", expiresAt };
  const recover = createCheckoutIntentRecovery(f.port, { ...f.owner, recordCheckoutIntent: async () => rejection });
  assert.deepEqual(await recover(actor, store, input, signal()), rejection);
  assert.deepEqual(await recover(actor, store, { ...input, expectedCartVersion: 5 }, signal()), { kind: "mismatch" });
  assert.deepEqual(await recover(actor, store, undefined, signal()), { kind: "not-found", expiresAt });
  assert.deepEqual(f.calls, [["GET", actor, store, operation]]);
  assert.equal(f.generated(), 1);
});

test("recipient accessors cannot be evaluated or persist a generation", async () => {
  const f = fixture(), recover = createCheckoutIntentRecovery(f.port, f.owner);
  const command = { ...input };
  Object.defineProperty(command, "recipientPurpose", { enumerable: true, get: () => assert.fail("accessor executed") });
  assert.deepEqual(await recover(actor, store, command, signal()), { kind: "unavailable" });
  assert.deepEqual(f.calls, []);
  assert.equal(f.saved.size, 0);
});

test("abort retires a stalled storage write without releasing its recovery lock", async () => {
  const f = fixture();
  let release, entered;
  const writing = new Promise(resolve => { entered = resolve; });
  const write = f.port.write;
  f.port.write = async (key, raw) => {
    entered();
    await new Promise(resolve => { release = resolve; });
    await write(key, raw);
  };
  const recover = createCheckoutIntentRecovery(f.port, f.owner);
  const controller = new AbortController();
  const first = recover(actor, store, input, controller.signal);
  await writing;
  controller.abort();
  const result = await Promise.race([first, new Promise(resolve => setImmediate(() => resolve("still-pending")))]);
  try {
    assert.deepEqual(result, { kind: "unavailable" });
    const successor = recover(actor, store, undefined, signal());
    assert.equal(await Promise.race([successor, new Promise(resolve => setImmediate(() => resolve("locked")))]), "locked");
    release();
    assert.deepEqual(await successor, { kind: "not-found", expiresAt });
    assert.equal(f.generated(), 1);
    assert.deepEqual(f.calls, [["GET", actor, store, operation]]);
  } finally { release(); }
});
test("recovery deadline includes waiting for the lock, and a late grant cannot dispatch", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture();
  let grant, waiting;
  const entered = new Promise(resolve => { waiting = resolve; });
  f.port.lock = (_key, _signal, action) => new Promise((resolve, reject) => {
    grant = () => Promise.resolve().then(action).then(resolve, reject);
    waiting();
  });
  const recover = createCheckoutIntentRecovery(f.port, f.owner);
  const pending = recover(actor, store, input, signal());
  await entered;
  t.mock.timers.tick(30000);
  assert.deepEqual(await pending, { kind: "unavailable" });
  await grant();
  assert.equal(f.generated(), 0);
  assert.deepEqual(f.calls, []);
});

test("elapsed monotonic budget denies a late digest even before the timeout callback", async t => {
  const f = fixture();
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const digest = f.port.digest;
  f.port.digest = async value => {
    now = 30001;
    return digest(value);
  };
  assert.deepEqual(await createCheckoutIntentRecovery(f.port, f.owner)(actor, store, input, signal()), { kind: "unavailable" });
  assert.deepEqual(f.calls, []);
  assert.equal(f.saved.size, 0);
});

test("expired absence cannot authorize a replay of the original write", async () => {
  const f = fixture();
  const recover = createCheckoutIntentRecovery(f.port, f.owner);
  await recover(actor, store, input, signal());
  f.owner.readCheckoutIntent = async () => ({ kind: "not-found", expiresAt: Date.now() - 1 });
  assert.deepEqual(await recover(actor, store, input, signal()), { kind: "unavailable" });
  assert.equal(f.calls.filter(c => c[0] === "POST").length, 1);
  assert.equal(f.generated(), 1);
});

test("recovery uses the initiating family for every owner call without storing a session identifier", async () => {
  const f = fixture();
  const first = "11111111-1111-4111-a111-111111111111";
  const second = "22222222-2222-4222-a222-222222222222";
  const seen = [];
  const owner = {
    readCheckoutIntent: async (a,s,op,lifetime,family) => {
      seen.push(["GET",family,op]);
      return f.owner.readCheckoutIntent(a,s,op,lifetime);
    },
    recordCheckoutIntent: async (a,s,op,submitted,lifetime,family) => {
      seen.push(["POST",family,op]);
      return f.owner.recordCheckoutIntent(a,s,op,submitted,lifetime);
    },
  };
  const recover = createCheckoutIntentRecovery(f.port,owner);
  assert.equal((await recover(actor,store,input,signal(),first)).kind,"unknown");
  f.admit();
  assert.equal((await recover(actor,store,input,signal(),second)).kind,"recorded");
  assert.deepEqual(seen,[["POST",first,operation],["GET",second,operation],["POST",second,operation]]);
  assert.equal(f.generated(),1);
  const raw = [...f.saved.values()][0];
  assert.equal(raw.includes(first),false);
  assert.equal(raw.includes(second),false);
});
