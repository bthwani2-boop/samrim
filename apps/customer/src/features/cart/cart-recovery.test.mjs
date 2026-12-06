import assert from "node:assert/strict";
import { test } from "node:test";
import { DshCartError } from "@bthwani/dsh";
import { createCartRecovery } from "./cart-recovery.ts";
import { cartRecoveryFixture } from "./cart-recovery-test-support.mjs";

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
