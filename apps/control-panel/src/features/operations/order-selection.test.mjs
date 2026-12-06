import assert from "node:assert/strict";
import test from "node:test";
import { orderPreparationHref, parseOrderSelection } from "./order-selection.ts";

const orderId = `order-${"a".repeat(32)}`;
const storeId = "market-sanaa";

test("order preparation has exactly empty, unresolved Store and selected URL states", () => {
  assert.deepEqual(parseOrderSelection({}), { kind: "empty" });
  assert.deepEqual(parseOrderSelection({ orderId }), { kind: "needs-store", orderId });
  assert.deepEqual(parseOrderSelection({ orderId, storeId }), { kind: "selected", orderId, storeId });
  assert.deepEqual(parseOrderSelection(Object.assign(Object.create(null), { orderId, storeId })), { kind: "selected", orderId, storeId });
});

test("order preparation rejects all unadmitted fields before reading or reflecting any selector", () => {
  let reads = 0;
  const invalid = [
    null, [], { storeId }, { orderId: undefined }, { orderId, storeId: undefined },
    { orderId, storeId: "" }, { orderId: [orderId], storeId }, { orderId, storeId: [storeId] },
    { orderId: "invalid", storeId }, { orderId, storeId: "../store" }, { orderId, role: "operator" },
    Object.create({ orderId, storeId }),
    Object.defineProperty({}, "role", { value: "foreign" }),
    Object.defineProperty({}, "orderId", { enumerable: true, get() { reads++; return orderId; } }),
    { orderId, storeId, [Symbol("actor")]: "foreign" },
  ];
  for (const query of invalid) assert.deepEqual(parseOrderSelection(query), { kind: "invalid" });
  assert.equal(reads, 0);
});

test("issued links use the same selection contract and never invent or accept foreign Store authority", () => {
  assert.equal(orderPreparationHref(orderId, {}), `/operations?orderId=${orderId}`);
  assert.equal(orderPreparationHref(orderId, { storeId }), `/operations?orderId=${orderId}&storeId=${storeId}`);
  for (const query of [null, { storeId: undefined }, { storeId: [storeId] }, { storeId: "" }, { storeId, orderId }, { actorId: "operator" }]) {
    assert.equal(orderPreparationHref(orderId, query), null);
  }
  assert.equal(orderPreparationHref("invalid", {}), null);
});
