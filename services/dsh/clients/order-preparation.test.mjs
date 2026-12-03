import assert from "node:assert/strict";
import { test } from "node:test";
import { listCurrentCustomerOrders, listCurrentMerchantStoreOrders, orderDirectoryEntryPrecedes, readOrderPreparation } from "./index.ts";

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

test("confirmed Order directory binds the active Customer and the owner cursor", async t => {
  const actorId = "customer-a";
  const after = "order-000000000000000000000000000000ff";
  const orders = Array.from({ length: 20 }, (_, index) => ({
    orderId: `order-${(20 - index).toString(16).padStart(32, "0")}`,
    storeId: store,
    confirmedAt: "2026-12-03T12:30:00.000001Z",
  }));
  const valid = { actorId, orders, nextCursor: order };
  let payload = valid;
  let status = 200;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, `${origin}/v1/customers/me/orders?after=${after}`);
    assert.equal(init.headers.Authorization, `Bearer ${bearer}`);
    assert.equal(init.method, "GET");
    return Response.json(payload, { status, headers: { "Cache-Control": "no-store" } });
  });
  assert.deepEqual(await listCurrentCustomerOrders(origin, bearer, actorId, after), valid);
  for (const invalid of [
    { ...valid, actorId: "customer-b" },
    { ...valid, orders: [{ ...orders[0], orderId: after }, ...orders.slice(1)] },
    { ...valid, orders: [orders[0], ...orders] },
    { ...valid, nextCursor: after },
    { ...valid, orders: [{ ...orders[0], payment: "COLLECTED" }, ...orders.slice(1)] },
  ]) {
    payload = invalid;
    await assert.rejects(listCurrentCustomerOrders(origin, bearer, actorId, after), { code: "OWNER_RESPONSE_INVALID" });
  }
  payload = { actorId, orders: [] };
  assert.deepEqual(await listCurrentCustomerOrders(origin, bearer, actorId, after), payload);
  payload = { error: "NOT_FOUND" };
  status = 404;
  await assert.rejects(listCurrentCustomerOrders(origin, bearer, actorId, after), { status: 404, code: "NOT_FOUND" });
});

test("Merchant directory binds the signed-in owner, selected Store and cursor", async t => {
  const actorId = "merchant-a";
  const after = "order-000000000000000000000000000000ff";
  const orders = Array.from({ length: 20 }, (_, i) => ({
    orderId: "order-" + (20 - i).toString(16).padStart(32, "0"),
    storeId: store, confirmedAt: "2026-12-03T12:30:00.000001Z",
  }));
  const valid = { actorId, storeId: store, orders, nextCursor: order };
  let payload = valid;
  let status = 200;
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, origin + "/v1/stores/" + store + "/orders?after=" + after);
    assert.equal(init.headers.Authorization, "Bearer " + bearer);
    assert.equal(init.method, "GET");
    calls++;
    return Response.json(payload, { status, headers: { "Cache-Control": "no-store" } });
  });
  assert.deepEqual(await listCurrentMerchantStoreOrders(origin, bearer, actorId, store, after), valid);
  for (const invalid of [
    { ...valid, actorId: "merchant-b" },
    { ...valid, storeId: "store-b" },
    { ...valid, orders: [{ ...orders[0], storeId: "store-b" }, ...orders.slice(1)] },
    { ...valid, orders: [{ ...orders[0], orderId: after }, ...orders.slice(1)] },
    { ...valid, nextCursor: after },
    { ...valid, payment: "COLLECTED" },
  ]) {
    payload = invalid;
    await assert.rejects(listCurrentMerchantStoreOrders(origin, bearer, actorId, store, after), { code: "OWNER_RESPONSE_INVALID" });
  }
  payload = { actorId, storeId: store, orders: [] };
  assert.deepEqual(await listCurrentMerchantStoreOrders(origin, bearer, actorId, store, after), payload);
  payload = { error: "NOT_FOUND" };
  status = 404;
  await assert.rejects(listCurrentMerchantStoreOrders(origin, bearer, actorId, store, after), { status: 404, code: "NOT_FOUND" });
  await assert.rejects(listCurrentMerchantStoreOrders(origin, bearer, actorId, "foreign/store", after), { status: 400 });
  await assert.rejects(listCurrentMerchantStoreOrders("http://example.invalid:3212", bearer, actorId, store, after), { status: 503 });
  assert.equal(calls, 9);
});


test("Customer and Merchant directories reject pages that violate the owner's descending order", async t => {
  const earlierId = "order-00000000000000000000000000000001";
  const laterId = "order-00000000000000000000000000000002";
  const make = (orderId, confirmedAt) => ({ orderId, storeId: store, confirmedAt });
  const next = [
    make(earlierId, "2026-12-03T13:30:00.000002+01:00"),
    make(laterId, "2026-12-03T12:30:00.000001Z"),
  ];
  let orders = next;
  for (const actorId of ["customer-a", "merchant-a"]) {
    const merchant = actorId === "merchant-a";
    const request = merchant
      ? () => listCurrentMerchantStoreOrders(origin, bearer, actorId, store)
      : () => listCurrentCustomerOrders(origin, bearer, actorId);
    const mock = t.mock.method(globalThis, "fetch", async () => Response.json(
      { actorId, ...(merchant ? { storeId: store } : {}), orders },
      { headers: { "Cache-Control": "no-store" } },
    ));
    orders = next;
    assert.deepEqual((await request()).orders, [make(earlierId, "2026-12-03T12:30:00.000002Z"), next[1]]);
    orders = [...next].reverse();
    await assert.rejects(request(), { code: "OWNER_RESPONSE_INVALID" });
    orders = [make(earlierId, "2026-12-03T12:30:00.100Z"), make(laterId, "2026-12-03T12:30:00.1Z")];
    await assert.rejects(request(), { code: "OWNER_RESPONSE_INVALID" });
    orders.reverse();
    assert.deepEqual((await request()).orders, orders);
    mock.mock.restore();
  }
});

test("order directories publish UTC confirmation times at owner precision and reject out-of-range instants", async t => {
  let confirmedAt;
  t.mock.method(globalThis, "fetch", async url => {
    const merchant = url.includes("/stores/");
    return Response.json({
      actorId: merchant ? "merchant-a" : "customer-a",
      ...(merchant ? { storeId: store } : {}),
      orders: [{ orderId: order, storeId: store, confirmedAt }],
    }, { headers: { "Cache-Control": "no-store" } });
  });
  for (const request of [
    () => listCurrentCustomerOrders(origin, bearer, "customer-a"),
    () => listCurrentMerchantStoreOrders(origin, bearer, "merchant-a", store),
  ]) {
    for (const [wire, utc] of [
      ["2026-12-03T00:30:00.0000020+01:00", "2026-12-02T23:30:00.0000020Z"],
      ["0001-01-01T01:00:00+01:00", "0001-01-01T00:00:00Z"],
      ["9999-12-31T22:59:59.999999-01:00", "9999-12-31T23:59:59.999999Z"],
    ]) {
      confirmedAt = wire;
      assert.equal((await request()).orders[0].confirmedAt, utc);
    }
    for (const wire of ["0000-01-01T00:00:00Z", "0001-01-01T00:59:59+01:00", "9999-12-31T23:00:00-01:00"]) {
      confirmedAt = wire;
      await assert.rejects(request(), { code: "OWNER_RESPONSE_INVALID" }, wire);
    }
  }
});

test("directory boundary comparison admits complete timestamps and retains arbitrary fractional precision", () => {
  const earlierId = "order-00000000000000000000000000000001";
  const laterId = "order-00000000000000000000000000000002";
  const make = (orderId, confirmedAt) => ({ orderId, storeId: store, confirmedAt });
  const zeroes = "0".repeat(32768);
  const earlier = make(laterId, "2026-12-03T12:30:00Z");
  const later = make(earlierId, "2026-12-03T13:30:00." + zeroes + "1+01:00");
  assert.equal(orderDirectoryEntryPrecedes(later, earlier), true);
  assert.equal(orderDirectoryEntryPrecedes(earlier, later), false);
  const equal = make(earlierId, "2026-12-03T12:30:00." + zeroes + "Z");
  assert.equal(orderDirectoryEntryPrecedes(earlier, equal), true);
  const malformed = make(laterId, "2026-12-03T12:30:01.lettersZ");
  assert.equal(orderDirectoryEntryPrecedes(malformed, earlier), false);
});
