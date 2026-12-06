import assert from "node:assert/strict";
import { test } from "node:test";
import { readOrder, verifyOrderSession } from "./order-transport.web.ts";

test("Customer Web order adapter binds reads and continuation to the original browser family", async t => {
  const identity = "http://identity.bthwani.localhost:3211";
  const dsh = "http://dsh.bthwani.localhost:3212";
  const actorId = "customer-a";
  const familyId = "12345678-1234-4234-8234-123456789abc";
  const successor = "12345678-1234-4234-8234-123456789abd";
  const orderId = "order-00000000000000000000000000000001";
  const storeId = "store-a";
  const grant = Buffer.alloc(68, 7).toString("base64url");
  const session = { actorId, role: "customer", sessionExpiresAt: new Date(Date.now() + 60000).toISOString() };
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  const location = { origin: "http://customer.bthwani.localhost:8081" };
  Object.defineProperty(globalThis, "location", { configurable: true, value: location });
  t.after(() => previous ? Object.defineProperty(globalThis, "location", previous) : Reflect.deleteProperty(globalThis, "location"));
  let family = familyId;
  const calls = [];
  const preparation = { storeId, orderId, fulfillmentMode: "CUSTOMER_PICKUP", stage: "READY_FOR_PICKUP", version: 4 };
  const reply = value => Response.json(value, { headers: { "Cache-Control": "no-store" } });
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push(url);
    if (url === identity + "/v1/browser/sessions/current") {
      return reply({ enabled: true, renewalRequired: false, session, familyId: family });
    }
    if (url === identity + "/v1/browser/sessions/owner-grant") {
      assert.equal(init.headers["X-Session-Context"], "customer:" + actorId + ":" + familyId);
      return reply({ grant, expiresAt: new Date(Date.now() + 15000).toISOString() });
    }
    assert.equal(init.method, "GET");
    assert.equal(init.credentials, "omit");
    assert.equal(init.headers.Authorization, "Bearer " + grant);
    return reply(url.endsWith("/preparation") ? preparation : { actorId, orders: [] });
  });
  const signal = new AbortController().signal;
  const first = await readOrder({ kind: "list" }, signal);
  assert.deepEqual(first.value, { actorId, familyId, content: { kind: "list", page: { actorId, orders: [] } } });
  assert.equal((await verifyOrderSession(signal, actorId, familyId)).familyId, familyId);
  await readOrder({ kind: "list" }, signal, actorId, orderId, familyId);
  const detail = await readOrder({ kind: "detail", storeId, orderId }, signal, actorId, undefined, familyId);
  assert.deepEqual(detail.value.content, { kind: "detail", preparation });
  assert.deepEqual(calls.filter(url => url.startsWith(dsh)), [
    dsh + "/v1/customers/me/orders",
    dsh + "/v1/customers/me/orders?after=" + orderId,
    dsh + "/v1/stores/" + storeId + "/orders/" + orderId + "/preparation",
  ]);
  family = successor;
  const before = calls.filter(url => url.startsWith(dsh)).length;
  await assert.rejects(readOrder({ kind: "list" }, signal, actorId, orderId, familyId), { code: "SESSION_CONTEXT_CHANGED" });
  assert.equal(calls.filter(url => url.startsWith(dsh)).length, before);
  const total = calls.length;
  await assert.rejects(verifyOrderSession(signal, undefined, undefined), { status: 401, code: "UNAUTHORIZED" });
  await assert.rejects(readOrder({ kind: "list" }, signal, actorId), { status: 401 });
  location.origin = "http://localhost:8081";
  await assert.rejects(readOrder({ kind: "list" }, signal), { status: 503 });
  assert.equal(calls.length, total);
});
