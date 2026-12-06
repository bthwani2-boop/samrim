import assert from "node:assert/strict";
import { test } from "node:test";
import { createCustomerNotificationTransport } from "./inbox-transport.web.ts";

const actorId = "recipient-a";
const id = "captain-standing-2";
const ownerPath = "/v1/actors/me/notifications";
const session = () => ({ actorId, role: "customer", sessionExpiresAt: new Date(Date.now() + 600000).toISOString() });
const item = { id, kind: "CAPTAIN_STANDING_APPROVED", occurredAt: "2026-12-01T05:00:00.000000Z", read: false };
const signal = () => AbortSignal.timeout(5000);

test("direct browser inbox never adopts a replacement family or dispatches through BFF", async t => {
  const identity = "http://identity.bthwani.localhost:3211";
  const dsh = "http://dsh.bthwani.localhost:3212";
  const firstFamily = "12345678-1234-4234-8234-123456789abc";
  const replacement = "12345678-1234-4234-8234-123456789abd";
  const grant = Buffer.alloc(68, 7).toString("base64url");
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://customer.bthwani.localhost:8081" } });
  t.after(() => previous ? Object.defineProperty(globalThis, "location", previous) : Reflect.deleteProperty(globalThis, "location"));
  let familyId = firstFamily;
  let replaceAfterWrite = false;
  const operations = [];
  const calls = [];
  const verified = session();
  const reply = body => Response.json(body, { headers: { "Cache-Control": "no-store" } });
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.ok(!url.startsWith("/api/"), "direct origin dispatched through BFF");
    if (url === identity + "/v1/browser/sessions/current") return reply({ enabled: true, session: verified, renewalRequired: false, familyId });
    if (url === identity + "/v1/browser/sessions/owner-grant") {
      assert.equal(init.headers["X-Session-Context"], "customer:" + actorId + ":" + familyId);
      operations.push(init.headers["X-Bthwani-Owner-Operation"]);
      return reply({ grant, expiresAt: new Date(Date.now() + 15000).toISOString() });
    }
    assert.equal(init.headers.Authorization, "Bearer " + grant);
    assert.equal(init.credentials, "omit");
    assert.equal(init.body, undefined);
    calls.push([url, init.method]);
    if (init.method === "GET") {
      assert.equal(url, dsh + ownerPath + "?includeOrderReadiness=1");
      return reply({ actorId, items: [item], unreadCount: 1 });
    }
    assert.equal(url, dsh + ownerPath + "/" + id + "/read");
    if (replaceAfterWrite) familyId = replacement;
    return reply({ actorId, id, read: true });
  });
  const inbox = createCustomerNotificationTransport();
  await assert.rejects(inbox.read(signal(), actorId), { status: 401 });
  await assert.rejects(inbox.acknowledge(signal(), actorId, id), { status: 401 });
  assert.equal(calls.length, 0);
  assert.deepEqual(operations, []);
  assert.deepEqual((await inbox.read(signal())).value.items, [item]);
  await assert.rejects(inbox.acknowledge(signal(), "foreign", id), { status: 401 });
  assert.equal(calls.length, 1);
  replaceAfterWrite = true;
  await assert.rejects(inbox.acknowledge(signal(), actorId, id), { code: "OPERATION_RESULT_UNKNOWN" });
  await assert.rejects(inbox.read(signal(), actorId), { status: 401 });
  await assert.rejects(inbox.acknowledge(signal(), actorId, id), { status: 401 });
  assert.equal(calls.length, 2);
  assert.deepEqual(operations, ["listCurrentActorNotifications", "markCurrentActorNotificationRead"]);
  replaceAfterWrite = false;
  const newVisit = createCustomerNotificationTransport();
  assert.deepEqual((await newVisit.read(signal())).value.items, [item]);
  assert.equal((await newVisit.acknowledge(signal(), actorId, id)).value.read, true);
});
