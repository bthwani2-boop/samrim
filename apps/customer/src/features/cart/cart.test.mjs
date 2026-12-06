import assert from "node:assert/strict";
import { test } from "node:test";
import { DshCartError } from "@bthwani/dsh";
import { cartRecoveryFixture } from "./cart-recovery-test-support.mjs";
import { createCartDisplayLifetime, createCartRecovery } from "./cart-session.ts";

const command = () => ({
  operationId: "cart-original-001",
  expectedVersion: 4,
  lines: [{ offerId: "offer-a", quantity: 3 }],
});
const unknown = () => new DshCartError(0, "OPERATION_RESULT_UNKNOWN");
const unexpectedSend = async () => assert.fail("inadmissible command dispatched");
const signal = () => new AbortController().signal;
const readPending = (recovery, actor, store) => recovery.read(actor, store, signal(), async pending => pending);
const sendPending = (recovery, actor, store, change, exchange) => recovery.prepareSend(change)(actor, store, signal(), exchange);

test("unknown result preserves immutable operation for exactly one Customer and Store", async () => {
  const { port } = cartRecoveryFixture();
  const recovery = createCartRecovery(port);
  const actor = "customer-a";
  const store = "store-a";
  const input = command();
  const original = structuredClone(input);
  const failure = unknown();
  await assert.rejects(sendPending(recovery, actor, store, input, async (payload, dispatch) => {
    dispatch();
    assert.ok(Object.isFrozen(payload));
    assert.ok(Object.isFrozen(payload.lines));
    assert.ok(Object.isFrozen(payload.lines[0]));
    throw failure;
  }), error => error === failure);
  input.operationId = "cart-mutated-001";
  input.expectedVersion = 5;
  input.lines[0].quantity = 99;
  input.lines.push({ offerId: "offer-b", quantity: 1 });
  const retained = await readPending(createCartRecovery(port), actor, store);
  assert.deepEqual(retained, original);
  assert.throws(() => { retained.lines[0].quantity = 5; }, TypeError);
  assert.equal(await readPending(recovery, "customer-b", store), undefined);
  assert.equal(await readPending(recovery, actor, "store-b"), undefined);
  for (const changed of [
    input,
    { ...original, operationId: "cart-different-001" },
    { ...original, expectedVersion: 5 },
    { ...original, lines: [] },
    { ...original, lines: [{ offerId: "offer-b", quantity: 3 }] },
    { ...original, lines: [{ offerId: "offer-a", quantity: 4 }] },
    { ...original, lines: new Array(1) },
  ]) {
    await assert.rejects(sendPending(recovery, actor, store, changed, unexpectedSend), {
      code: "CART_PENDING_RECONCILIATION",
    });
    assert.deepEqual(await readPending(recovery, actor, store), retained);
  }
  assert.deepEqual(await sendPending(recovery, actor, store, original, async (payload, dispatch) => {
    dispatch();
    assert.deepEqual(payload, retained);
    return { replay: true };
  }), { replay: true });
  assert.equal(await readPending(recovery, actor, store), undefined);
});

test("same scope serializes across controllers and rejects competing payload after uncertain dispatch", async () => {
  const { port } = cartRecoveryFixture();
  const recovery = createCartRecovery(port), resumed = createCartRecovery(port);
  const actor = "customer-concurrent", store = "store-a", change = command();
  let finish, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const waiting = new Promise(resolve => { finish = resolve; });
  const first = assert.rejects(sendPending(recovery, actor, store, change, async (_payload, dispatch) => {
    dispatch(); entered(); await waiting; throw unknown();
  }), { code: "OPERATION_RESULT_UNKNOWN" });
  await started;
  const second = assert.rejects(sendPending(resumed, actor, store, { ...change, operationId: "cart-competing-001" }, unexpectedSend), { code: "CART_PENDING_RECONCILIATION" });
  try {
    for (const [otherActor, otherStore] of [[actor, "store-b"], ["customer-other", store]]) {
      assert.equal(await sendPending(resumed, otherActor, otherStore, change, async (_payload, dispatch) => { dispatch(); return "accepted"; }), "accepted");
      assert.equal(await readPending(resumed, otherActor, otherStore), undefined);
    }
  } finally { finish(); }
  await Promise.all([first, second]);
  assert.deepEqual(await readPending(resumed, actor, store), change);
  await sendPending(resumed, actor, store, change, async (_payload, dispatch) => { dispatch(); });
  assert.equal(await readPending(recovery, actor, store), undefined);
});

test("uncertain or unauthorized failures retain the command; definitive owner rejection releases it", async () => {
  const { port } = cartRecoveryFixture();
  const recovery = createCartRecovery(port);
  for (const [status, code] of [[400, "INVALID_REQUEST"], [404, "STORE_OR_OFFER_NOT_AVAILABLE"],
    [409, "CART_VERSION_OR_OPERATION_CONFLICT"]]) {
    const actor = "customer-rejection";
    const store = "store-" + status;
    const change = { ...command(), lines: [] };
    for (const failure of [unknown(), new DshCartError(401, "UNAUTHORIZED"), new Error("lost response")]) {
      await assert.rejects(sendPending(recovery, actor, store, change, async (_payload, dispatch) => {
        dispatch();
        throw failure;
      }), error => error === failure);
      assert.deepEqual(await readPending(recovery, actor, store), change);
    }
    await assert.rejects(sendPending(recovery, actor, store, change, async (_payload, dispatch) => {
      dispatch();
      throw new DshCartError(status, code);
    }), { code });
    assert.equal(await readPending(recovery, actor, store), undefined);
    assert.equal(await sendPending(recovery, actor, store, {
      ...change, operationId: "cart-next-001",
    }, async (_payload, dispatch) => { dispatch(); return "accepted"; }), "accepted");
    assert.equal(await readPending(recovery, actor, store), undefined);
  }
});

test("invalid first command is rejected without opening a pending lease", async () => {
  const { port } = cartRecoveryFixture();
  const recovery = createCartRecovery(port);
  const actor = "customer-invalid";
  const store = "store-a";
  await assert.rejects(sendPending(recovery, actor, store, {
    ...command(), lines: new Array(1),
  }, unexpectedSend), { code: "INVALID_REQUEST" });
  assert.equal(await readPending(recovery, actor, store), undefined);
});

test("pre-dispatch failure cannot reserve a fresh command or release an uncertain command", async () => {
  const { port } = cartRecoveryFixture();
  const recovery = createCartRecovery(port);
  const actor = "customer-predispatch";
  const store = "store-a";
  const change = command();
  const refusal = new DshCartError(400, "INVALID_REQUEST");
  const preflight = async () => { throw refusal; };
  await assert.rejects(sendPending(recovery, actor, store, change, preflight), { code: "INVALID_REQUEST" });
  assert.equal(await readPending(recovery, actor, store), undefined);
  await assert.rejects(sendPending(recovery, actor, store, change, async (_payload, dispatch) => {
    dispatch();
    throw unknown();
  }), { code: "OPERATION_RESULT_UNKNOWN" });
  await assert.rejects(sendPending(recovery, actor, store, change, preflight), { code: "INVALID_REQUEST" });
  assert.deepEqual(await readPending(recovery, actor, store), change);
  await assert.rejects(sendPending(recovery, actor, store, change, async (_payload, dispatch) => {
    dispatch();
    throw new DshCartError(409, "UNRECOGNIZED");
  }), { code: "UNRECOGNIZED" });
  assert.deepEqual(await readPending(recovery, actor, store), change);
  await sendPending(recovery, actor, store, change, async (_payload, dispatch) => { dispatch(); });
  assert.equal(await readPending(recovery, actor, store), undefined);
});

test("storage write and removal verification fail closed without replacing the operation", async () => {
  const { port, storage } = cartRecoveryFixture();
  const recovery = createCartRecovery(port);
  const actor = "customer-storage", store = "store-a", change = command();
  await assert.rejects(sendPending(createCartRecovery({ ...port, write: async () => {} }), actor, store, change, unexpectedSend), { code: "OWNER_UNAVAILABLE" });
  await assert.rejects(sendPending(recovery, actor, store, change, async (_payload, dispatch) => { dispatch(); throw unknown(); }), { code: "OPERATION_RESULT_UNKNOWN" });
  const [key] = storage.keys();
  storage.set(key, "{broken");
  await assert.rejects(readPending(recovery, actor, store), { code: "OWNER_UNAVAILABLE" });
  await assert.rejects(sendPending(recovery, actor, store, change, unexpectedSend), { code: "OWNER_UNAVAILABLE" });
  storage.set(key, JSON.stringify(change));
  await assert.rejects(sendPending(createCartRecovery({ ...port, remove: async () => {} }), actor, store, change, async (_payload, dispatch) => { dispatch(); return "accepted"; }), { code: "OWNER_UNAVAILABLE" });
  assert.deepEqual(await readPending(recovery, actor, store), change);
});

test("private cart lifetime hides and cancels at the earliest owner expiry before renewing", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  let visible = false;
  const scopes = [];
  const stopped = [];
  const lifetime = createCartDisplayLifetime(() => visible, scope => {
    const index = scopes.push(scope) - 1;
    return () => stopped.push(index);
  });
  lifetime.sync();
  assert.equal(scopes.length, 0);
  visible = true;
  lifetime.sync();
  lifetime.sync();
  const first = scopes[0];
  assert.equal(first.isCurrent(), true);
  assert.equal(first.admitExpiry(2000), true);
  assert.equal(first.admitExpiry(1600), true);
  assert.equal(first.admitExpiry(2500), true);
  t.mock.timers.tick(599);
  assert.equal(first.isCurrent(), true);
  t.mock.timers.tick(1);
  assert.deepEqual(stopped, [0]);
  assert.equal(scopes.length, 2);
  assert.equal(first.isCurrent(), false);
  assert.equal(first.admitExpiry(9000), false);
  const next = scopes[1];
  assert.equal(next.admitExpiry(2400), true);
  visible = false;
  lifetime.sync();
  assert.equal(next.isCurrent(), false);
  assert.deepEqual(stopped, [0, 1]);
  t.mock.timers.tick(1000);
  assert.equal(scopes.length, 2);
  visible = true;
  lifetime.sync();
  assert.equal(scopes.length, 3);
  const last = scopes[2];
  assert.equal(last.admitExpiry(2700), true);
  lifetime.dispose();
  assert.equal(last.isCurrent(), false);
  t.mock.timers.tick(1000);
  lifetime.sync();
  assert.deepEqual(stopped, [0, 1, 2]);
  assert.equal(scopes.length, 3);
});

test("expired or hidden receipts cannot publish a cart snapshot", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  let visible = true;
  const scopes = [];
  let stopped = 0;
  const lifetime = createCartDisplayLifetime(() => visible, scope => {
    scopes.push(scope);
    return () => { stopped++; };
  });
  lifetime.sync();
  assert.equal(scopes[0].admitExpiry(999), false);
  assert.equal(scopes[0].isCurrent(), false);
  t.mock.timers.tick(1);
  assert.equal(stopped, 1);
  assert.equal(scopes.length, 2);
  visible = false;
  assert.equal(scopes[1].admitExpiry(3000), false);
  assert.equal(stopped, 2);
  visible = true;
  lifetime.sync();
  assert.equal(scopes[2].admitExpiry(NaN), false);
  assert.equal(stopped, 3);
  lifetime.dispose();
});

test("cart recovery snapshots the complete submitted command before waiting for hashing or the journal", async () => {
  const { port } = cartRecoveryFixture();
  const input = command(), original = structuredClone(input);
  const recovery = createCartRecovery(port);
  const before = Promise.withResolvers(), release = Promise.withResolvers();
  const hash = port.digest;
  port.digest = async value => { before.resolve(); await release.promise; return hash(value); };
  const result = sendPending(recovery, "customer-a", "store-a", input, async (payload, dispatch) => {
    dispatch();
    assert.deepEqual(payload, original);
    throw unknown();
  });
  const rejected = assert.rejects(result, {code: "OPERATION_RESULT_UNKNOWN"});
  await before.promise;
  input.operationId = "cart-mutated-001";
  input.lines[0].quantity = 77;
  release.resolve();
  await rejected;
  assert.deepEqual(await readPending(recovery, "customer-a", "store-a"), original);
});

test("cart display cannot regain expired evidence on clock rollback before its timer fires", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  let mono = 100;
  t.mock.method(performance, "now", () => mono);
  const scopes = [];
  const lifetime = createCartDisplayLifetime(() => true, scope => {
    scopes.push(scope);
    return () => {};
  });
  try {
    lifetime.sync();
    const first = scopes[0];
    assert.equal(first.admitExpiry(1500), true);
    mono += 600;
    t.mock.timers.setTime(1600);
    assert.equal(first.isCurrent(), false);
    t.mock.timers.setTime(500);
    assert.equal(first.isCurrent(), false);
    assert.equal(first.admitExpiry(3000), false);
  } finally { lifetime.dispose(); }
});
