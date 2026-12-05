import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { GET, POST } from "../../../app/api/customer-auth/notifications+api.ts";
import { customerCookieName } from "../access/customer-session-cookie.ts";
import { createCustomerNotificationTransport } from "./inbox-transport.web.ts";

const cookieOwner = () => process.env.BTHWANI_ISOLATED_IDENTITY_ORIGIN ?? "http://127.0.0.1:18102";
const browser = "http://localhost:18101";
const actorId = "recipient-a";
const token = Buffer.alloc(32, 7).toString("base64url");
const path = "/api/customer-auth/notifications";
const id = "captain-standing-2";
const ownerPath = "/v1/actors/me/notifications";
const session = () => ({ actorId, role: "customer", sessionExpiresAt: new Date(Date.now() + 600000).toISOString() });
const item = { id, kind: "CAPTAIN_STANDING_APPROVED", occurredAt: "2026-12-01T05:00:00.000000Z", read: false };
const signal = () => AbortSignal.timeout(5000);

function request(query = "", method = "GET", overrides = {}) {
  return new Request(browser + path + query, { method, headers: {
    Host: new URL(browser).host, "Sec-Fetch-Site": "same-origin",
    Cookie: `${customerCookieName(cookieOwner())}=${token}|${encodeURIComponent(cookieOwner())}|${encodeURIComponent(actorId)}`, "X-Customer-Context": actorId,
    ...(method === "POST" ? { Origin: browser } : {}), ...overrides,
  } });
}
function json(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}
async function listen(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  return `http://127.0.0.1:${server.address().port}`;
}
async function owners(t) {
  let current = session();
  let read = false;
  let revokeOnWrite = false;
  let revoked = false;
  let foreign = false;
  const calls = [];
  const identity = await listen(t, (req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    assert.equal(req.url, "/v1/sessions/current");
    if (revoked) res.setHeader("WWW-Authenticate", 'Bearer realm="identity"');
    return revoked ? json(res, 401, { error: "UNAUTHORIZED" }) : json(res, 200, current);
  });
  const dsh = await listen(t, (req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    calls.push([req.method, req.url]);
    const recipient = foreign ? "recipient-b" : actorId;
    if (req.method === "GET") {
      assert.ok(req.url === ownerPath || req.url === ownerPath + "?includeOrderReadiness=1");
      return json(res, 200, { actorId: recipient, items: [{ ...item, read }], unreadCount: read ? 0 : 1 });
    }
    assert.equal(req.url, ownerPath + "/" + id + "/read");
    assert.equal(req.headers["content-length"] ?? "0", "0");
    read = true;
    if (revokeOnWrite) revoked = true;
    return json(res, 200, { actorId: recipient, id, read });
  });
  const config = { BTHWANI_ISOLATED_TEST_MODE: "true", BTHWANI_ISOLATED_CUSTOMER_WEB_ORIGIN: browser,
    BTHWANI_ISOLATED_IDENTITY_ORIGIN: identity, BTHWANI_ISOLATED_DSH_ORIGIN: dsh };
  const old = Object.fromEntries(Object.keys(config).map(k => [k, process.env[k]]));
  Object.assign(process.env, config);
  t.after(() => { for (const [key, value] of Object.entries(old)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  return { calls, read: () => read, foreign: () => { foreign = true; }, revokeOnWrite: () => { revokeOnWrite = true; },
    changeActor: () => { current = { ...session(), actorId: "recipient-b" }; } };
}

test("BFF reads recipient inbox and confirms bodyless acknowledgement through actual SDK HTTP", async t => {
  const f = await owners(t);
  const page = await GET(request("?includeOrderReadiness=1"));
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await page.json(), { actorId, items: [item], unreadCount: 1 });
  for (let i = 0; i < 2; i++) {
    const ack = await POST(request("?eventId=" + id, "POST"));
    assert.equal(ack.status, 200);
    assert.deepEqual(await ack.json(), { actorId, id, read: true });
  }
  assert.deepEqual(await (await GET(request())).json(), { actorId, items: [{ ...item, read: true }], unreadCount: 0 });
  assert.deepEqual(f.calls.map(([, url]) => url), [ownerPath + "?includeOrderReadiness=1", ownerPath + "/" + id + "/read",
    ownerPath + "/" + id + "/read", ownerPath]);
});

test("BFF denies foreign and malformed requests before DSH and does not expose another recipient", async t => {
  const f = await owners(t);
  for (const query of ["?actorId=recipient-b", "?after=invalid", "?eventId=" + id, "?after=" + id + "&after=" + id,
    "?includeOrderReadiness=true", "?includeOrderReadiness=1&includeOrderReadiness=1"])
    assert.equal((await GET(request(query))).status, 400);
  assert.equal((await POST(request("?eventId=" + id, "POST", { Origin: "http://foreign.invalid" }))).status, 403);
  assert.equal((await POST(request("?eventId=" + id + "&after=" + id, "POST"))).status, 400);
  assert.equal((await GET(request("", "GET", { "X-Customer-Context": "recipient-b" }))).status, 403);
  assert.equal((await GET(request("", "GET", { Cookie: "" }))).status, 401);
  assert.equal(f.calls.length, 0);
  f.foreign();
  assert.equal((await GET(request())).status, 503);
});

test("BFF does not confirm an acknowledgement after Identity revocation", async t => {
  const f = await owners(t);
  f.revokeOnWrite();
  const ack = await POST(request("?eventId=" + id, "POST"));
  assert.equal(ack.status, 503);
  assert.deepEqual(await ack.json(), { error: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(f.read(), true);
  assert.equal((await GET(request())).status, 401);
  assert.equal(f.calls.length, 1);
});

test("browser uses same-origin cookie boundary and rejects session change after exchange", async t => {
  const f = await owners(t);
  let current = session();
  let changed = false;
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: { request: async (_name, _options, run) => run() } } });
  t.after(() => { if (original) Object.defineProperty(globalThis, "navigator", original); else delete globalThis.navigator; });
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === "/api/customer-auth") return Response.json({ enabled: true, session: current, renewalRequired: false }, { headers: { "Cache-Control": "no-store" } });
    if (typeof url === "string" && url.startsWith(path)) {
      assert.equal(init.credentials, "same-origin");
      assert.equal(init.redirect, "error");
      assert.equal(init.cache, "no-store");
      assert.equal(init.headers["X-Customer-Context"], actorId);
      const query = new URL(browser + url).search;
      const reply = await (init.method === "POST" ? POST(request(query, "POST")) : GET(request(query)));
      if (changed) current = { ...session(), actorId: "recipient-b" };
      return reply;
    }
    return fetch(url, init);
  });
  const inbox = createCustomerNotificationTransport();
  assert.deepEqual((await inbox.read(signal())).value.items, [item]);
  assert.equal((await inbox.acknowledge(signal(), actorId, id)).value.read, true);
  changed = true;
  await assert.rejects(inbox.read(signal(), actorId), { status: 401 });
  assert.equal(f.calls.length, 3);
});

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
