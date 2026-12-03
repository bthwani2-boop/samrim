import assert from "node:assert/strict";
import { test } from "node:test";
import { readOrderPreparation } from "./index.ts";

const origin = "http://127.0.0.1:3212";
const bearer = Buffer.alloc(32).toString("base64url");
const store = "store-a";
const order = "order-00000000000000000000000000000001";
const pickup = { storeId: store, orderId: order, fulfillmentMode: "CUSTOMER_PICKUP", stage: "READY_FOR_PICKUP", version: 4 };

test("preparation is read directly from DSH and binds the Store, Order, mode, stage and version", async t => {
  let payload = pickup;
  let status = 200;
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, `${origin}/v1/stores/${store}/orders/${order}/preparation`);
    assert.equal(init.method, "GET");
    assert.equal(init.body, undefined);
    assert.equal(init.headers.Authorization, `Bearer ${bearer}`);
    assert.equal(init.redirect, "error");
    calls++;
    return Response.json(payload, { status, headers: { "Cache-Control": "no-store" } });
  });
  for (const valid of [
    pickup,
    { ...pickup, stage: "CREATED", version: 1 },
    { ...pickup, fulfillmentMode: "PARTNER_CAPTAIN", stage: "READY_FOR_STORE_CAPTAIN" },
    { ...pickup, fulfillmentMode: "BTHWANI_CAPTAIN", stage: "READY_FOR_DISPATCH" },
  ]) {
    payload = valid;
    assert.deepEqual(await readOrderPreparation(origin, bearer, store, order), valid);
  }
  for (const invalid of [
    { ...pickup, storeId: "store-b" }, { ...pickup, orderId: order.replace(/1$/, "2") },
    { ...pickup, stage: "READY_FOR_DISPATCH" }, { ...pickup, version: 3 },
    { ...pickup, payment: "COLLECTED" }, { ...pickup, stage: "DELIVERED" },
  ]) {
    payload = invalid;
    await assert.rejects(readOrderPreparation(origin, bearer, store, order), { code: "OWNER_RESPONSE_INVALID" });
  }
  payload = { error: "NOT_FOUND" }; status = 404;
  await assert.rejects(readOrderPreparation(origin, bearer, store, order), { status: 404, code: "NOT_FOUND" });
  await assert.rejects(readOrderPreparation(origin, bearer, "foreign/store", order), { status: 400 });
  await assert.rejects(readOrderPreparation(origin, bearer, store, "checkout-00000000000000000000000000000001"), { status: 400 });
  await assert.rejects(readOrderPreparation("http://example.invalid:3212", bearer, store, order), { status: 503 });
  assert.equal(calls, 11);
});
