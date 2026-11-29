import assert from "node:assert/strict";
import { test } from "node:test";
import { DshCartError } from "@bthwani/dsh";
import { pendingCartChange, withPendingCartChange } from "./cart-session.ts";

const command = () => ({
  operationId: "cart-original-001",
  expectedVersion: 4,
  lines: [{ offerId: "offer-a", quantity: 3 }],
});
const unknown = () => new DshCartError(0, "OPERATION_RESULT_UNKNOWN");
const unexpectedSend = async () => assert.fail("inadmissible command dispatched");

test("unknown result preserves immutable operation for exactly one Customer and Store", async () => {
  const actor = "customer-a";
  const store = "store-a";
  const input = command();
  const original = structuredClone(input);
  const failure = unknown();
  await assert.rejects(withPendingCartChange(actor, store, input, async (payload, dispatch) => {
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
  const retained = pendingCartChange(actor, store);
  assert.deepEqual(retained, original);
  assert.throws(() => { retained.lines[0].quantity = 5; }, TypeError);
  assert.equal(pendingCartChange("customer-b", store), undefined);
  assert.equal(pendingCartChange(actor, "store-b"), undefined);
  for (const changed of [
    input,
    { ...original, operationId: "cart-different-001" },
    { ...original, expectedVersion: 5 },
    { ...original, lines: [] },
    { ...original, lines: [{ offerId: "offer-b", quantity: 3 }] },
    { ...original, lines: [{ offerId: "offer-a", quantity: 4 }] },
    { ...original, lines: new Array(1) },
  ]) {
    await assert.rejects(withPendingCartChange(actor, store, changed, unexpectedSend), {
      code: "CART_PENDING_RECONCILIATION",
    });
    assert.equal(pendingCartChange(actor, store), retained);
  }
  assert.deepEqual(await withPendingCartChange(actor, store, original, async (payload, dispatch) => {
    dispatch();
    assert.equal(payload, retained);
    return { replay: true };
  }), { replay: true });
  assert.equal(pendingCartChange(actor, store), undefined);
});

test("concurrent commands for the same scope cannot dispatch while independent scopes can", async () => {
  const actor = "customer-concurrent";
  const store = "store-a";
  const change = command();
  let finish;
  const first = withPendingCartChange(actor, store, change,
    (_payload, dispatch) => { dispatch(); return new Promise(resolve => { finish = resolve; }); });
  try {
    await assert.rejects(withPendingCartChange(actor, store, change, unexpectedSend), {
      code: "CART_PENDING_RECONCILIATION",
    });
    assert.deepEqual(pendingCartChange(actor, store), change);
    for (const [otherActor, otherStore] of [[actor, "store-b"], ["customer-other", store]]) {
      assert.equal(await withPendingCartChange(otherActor, otherStore, change, async (_payload, dispatch) => { dispatch(); return "accepted"; }), "accepted");
      assert.equal(pendingCartChange(otherActor, otherStore), undefined);
    }
  } finally {
    finish({ replay: false });
    assert.deepEqual(await first, { replay: false });
  }
  assert.equal(pendingCartChange(actor, store), undefined);
});

test("uncertain or unauthorized failures retain the command; definitive owner rejection releases it", async () => {
  for (const [status, code] of [[400, "INVALID_REQUEST"], [404, "STORE_OR_OFFER_NOT_AVAILABLE"],
    [409, "CART_VERSION_OR_OPERATION_CONFLICT"]]) {
    const actor = "customer-rejection";
    const store = "store-" + status;
    const change = { ...command(), lines: [] };
    for (const failure of [unknown(), new DshCartError(401, "UNAUTHORIZED"), new Error("lost response")]) {
      await assert.rejects(withPendingCartChange(actor, store, change, async (_payload, dispatch) => {
        dispatch();
        throw failure;
      }), error => error === failure);
      assert.deepEqual(pendingCartChange(actor, store), change);
    }
    await assert.rejects(withPendingCartChange(actor, store, change, async (_payload, dispatch) => {
      dispatch();
      throw new DshCartError(status, code);
    }), { code });
    assert.equal(pendingCartChange(actor, store), undefined);
    assert.equal(await withPendingCartChange(actor, store, {
      ...change, operationId: "cart-next-001",
    }, async (_payload, dispatch) => { dispatch(); return "accepted"; }), "accepted");
    assert.equal(pendingCartChange(actor, store), undefined);
  }
});

test("invalid first command is rejected without opening a pending lease", async () => {
  const actor = "customer-invalid";
  const store = "store-a";
  await assert.rejects(withPendingCartChange(actor, store, {
    ...command(), lines: new Array(1),
  }, unexpectedSend), { code: "INVALID_REQUEST" });
  assert.equal(pendingCartChange(actor, store), undefined);
});

test("pre-dispatch failure cannot reserve a fresh command or release an uncertain command", async () => {
  const actor = "customer-predispatch";
  const store = "store-a";
  const change = command();
  const refusal = new DshCartError(400, "INVALID_REQUEST");
  const preflight = async () => { throw refusal; };
  await assert.rejects(withPendingCartChange(actor, store, change, preflight), { code: "INVALID_REQUEST" });
  assert.equal(pendingCartChange(actor, store), undefined);
  await assert.rejects(withPendingCartChange(actor, store, change, async (_payload, dispatch) => {
    dispatch();
    throw unknown();
  }), { code: "OPERATION_RESULT_UNKNOWN" });
  await assert.rejects(withPendingCartChange(actor, store, change, preflight), { code: "INVALID_REQUEST" });
  assert.deepEqual(pendingCartChange(actor, store), change);
  await assert.rejects(withPendingCartChange(actor, store, change, async (_payload, dispatch) => {
    dispatch();
    throw new DshCartError(409, "UNRECOGNIZED");
  }), { code: "UNRECOGNIZED" });
  assert.deepEqual(pendingCartChange(actor, store), change);
  await withPendingCartChange(actor, store, change, async (_payload, dispatch) => { dispatch(); });
  assert.equal(pendingCartChange(actor, store), undefined);
});
