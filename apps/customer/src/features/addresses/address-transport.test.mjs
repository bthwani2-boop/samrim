import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { IdentityClientError, identityOperations } from "@bthwani/identity";
import { GET, PUT } from "../../../app/api/customer-auth/addresses+api.ts";
import { GET as serviceability } from "../../../app/api/customer-auth/serviceability+api.ts";
import { customerCookieName } from "../access/customer-session-cookie.ts";
import { createNativeAddressTransport, runAddressOperation } from "./address-session.ts";
import { readVerifiedAddress, readVerifiedAddresses, readVerifiedDeliveryServiceability, verifyAddressSession, writeVerifiedAddress } from "./address-transport.web.ts";

const cookieOwner = () => process.env.BTHWANI_ISOLATED_IDENTITY_ORIGIN ?? "http://127.0.0.1:18102";
const browser = "http://localhost:18102";
const path = "/api/customer-auth/addresses";
const servicePath = "/api/customer-auth/serviceability";
const actor = "fixture-customer";
const id = "addr-" + "1".repeat(32);
const store = "store-a";
const token = Buffer.alloc(32, 19).toString("base64url");
const change = { cityId: "sanaa", label: "Home", details: "Synthetic address", latitude: 15.3, longitude: 44.2, expectedVersion: 0 };
const { expectedVersion: _expectedVersion, ...fields } = change;
const address = { id, ...fields, version: 1 };
const signal = () => AbortSignal.timeout(8000);
const session = (actorId = actor) => ({ actorId, role: "customer", sessionExpiresAt: new Date(Date.now() + 600000).toISOString() });
const json = (res, status, body) => {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
};
function request(route = path, query = "", method = "GET", body, overrides = {}) {
  return new Request(browser + route + query, { method, headers: {
    Host: new URL(browser).host, "Sec-Fetch-Site": "same-origin",
    Cookie: customerCookieName(cookieOwner()) + "=" + token + "|" + encodeURIComponent(cookieOwner()) + "|" + encodeURIComponent(actor), "X-Customer-Context": encodeURIComponent(actor),
    ...(method === "PUT" ? { Origin: browser, "Content-Type": "application/json" } : {}), ...overrides,
  }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
async function listen(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  return "http://127.0.0.1:" + server.address().port;
}
async function owners(t) {
  let identity = session();
  let revoked = false;
  let identityFailure, changeAfterExchange;
  let revokeAfterWrite = false;
  let nextFailure = null;
  let row = null;
  let badReceipt = false;
  const calls = [];
  const identityOrigin = await listen(t, (req, res) => {
    assert.equal(req.url, identityOperations.getVerifiedIdentitySession.path);
    assert.equal(req.headers.authorization, "Bearer " + token);
    if (identityFailure?.status === 401 || revoked) res.setHeader("WWW-Authenticate", 'Bearer realm="identity"');
    if (identityFailure) return json(res, identityFailure.status, { error: identityFailure.code });
    return revoked ? json(res, 401, { error: "UNAUTHORIZED" }) : json(res, 200, identity);
  });
  const dshOrigin = await listen(t, async (req, res) => {
    assert.equal(req.headers.authorization, "Bearer " + token);
    calls.push([req.method, req.url]);
    if (changeAfterExchange) identity = changeAfterExchange;
    if (nextFailure) {
      const { status, code } = nextFailure;
      nextFailure = null;
      return json(res, status, { error: code });
    }
    const url = new URL(req.url, "http://localhost");
    const actorId = identity.actorId;
    if (url.pathname === "/v1/addresses") {
      const after = url.searchParams.get("after");
      return json(res, 200, { actorId, items: row && (!after || row.id > after) ? [row] : [] });
    }
    if (url.pathname === "/v1/carts/" + store + "/serviceability") {
      assert.equal(url.searchParams.get("addressId"), id);
      return json(res, 200, { actorId, storeId: store, addressId: id, status: "UNAVAILABLE" });
    }
    assert.equal(url.pathname, "/v1/addresses/" + id);
    if (req.method === "GET") return row ? json(res, 200, { actorId, address: row }) : json(res, 404, { error: "ADDRESS_NOT_FOUND" });
    assert.equal(req.method, "PUT");
    let data = "";
    for await (const chunk of req) data += chunk;
    const { expectedVersion, ...command } = JSON.parse(data);
    const proposed = { id, ...command, version: expectedVersion + 1 };
    const replay = JSON.stringify(row) === JSON.stringify(proposed);
    if (!replay && (row?.version ?? 0) !== expectedVersion) return json(res, 409, { error: "ADDRESS_VERSION_CONFLICT" });
    row = proposed;
    if (revokeAfterWrite) revoked = true;
    return json(res, 200, { actorId, address: badReceipt ? { ...row, label: "Different receipt" } : row, replay });
  });
  const config = {
    BTHWANI_ISOLATED_TEST_MODE: "true", BTHWANI_ISOLATED_CUSTOMER_WEB_ORIGIN: browser,
    BTHWANI_ISOLATED_IDENTITY_ORIGIN: identityOrigin, BTHWANI_ISOLATED_DSH_ORIGIN: dshOrigin,
  };
  const old = Object.fromEntries(Object.keys(config).map(key => [key, process.env[key]]));
  Object.assign(process.env, config);
  t.after(() => { for (const [key,value] of Object.entries(old)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  return { calls, identityOrigin, dshOrigin, row: () => row,
    changeIdentity: value => { identity = value; },
    changeAfterExchange: value => { changeAfterExchange = value; },
    failIdentity: (status, code) => { identityFailure = { status, code }; },
    revokeAfterWrite: () => { revokeAfterWrite = true; },
    failNext: (status, code) => { nextFailure = { status, code }; },
    badReceipt: () => { badReceipt = true; },
  };
}

test("actual private address routes bind the actor, exact command, replay, pagination and serviceability", async t => {
  const f = await owners(t);
  assert.deepEqual(await (await GET(request())).json(), { actorId: actor, items: [] });
  assert.equal((await GET(request(path, "?addressId=" + id))).status, 404);
  const saved = await PUT(request(path, "?addressId=" + id, "PUT", change));
  assert.equal(saved.status, 200);
  assert.equal(saved.headers.get("Cache-Control"), "no-store");
  assert.equal(saved.headers.get("Set-Cookie"), null);
  assert.deepEqual(await saved.json(), { actorId: actor, address, replay: false });
  assert.deepEqual(await (await PUT(request(path, "?addressId=" + id, "PUT", change))).json(), { actorId: actor, address, replay: true });
  const conflict = await PUT(request(path, "?addressId=" + id, "PUT", { ...change, label: "Other" }));
  assert.equal(conflict.status, 409);
  assert.deepEqual(await conflict.json(), { error: "ADDRESS_VERSION_CONFLICT" });
  assert.deepEqual(await (await GET(request(path, "?addressId=" + id))).json(), { actorId: actor, address });
  assert.deepEqual(await (await GET(request(path, "?after=" + id))).json(), { actorId: actor, items: [] });
  assert.deepEqual(await (await serviceability(request(servicePath, "?storeId=" + store + "&addressId=" + id))).json(),
    { actorId: actor, storeId: store, addressId: id, status: "UNAVAILABLE" });
  assert.deepEqual(f.row(), address);
  assert.equal(f.calls.length, 8);
});

test("address boundary denies cross-origin, spoofed context, malformed query/body and wrong role before owner traffic", async t => {
  const f = await owners(t);
  for (const query of ["?actorId=other", "?after=bad", "?addressId=" + id + "&addressId=" + id, "?after=" + id + "&addressId=" + id]) {
    assert.equal((await GET(request(path, query))).status, 400);
  }
  for (const headers of [{ Origin: "http://foreign.invalid" }, { "Sec-Fetch-Site": "cross-site" }, { "X-Actor-Id": "other" }, { Host: "foreign.invalid" }]) {
    assert.equal((await PUT(request(path, "?addressId=" + id, "PUT", change, headers))).status, 403);
  }
  assert.equal((await GET(request(path, "", "GET", undefined, { Cookie: "" }))).status, 401);
  assert.equal((await GET(request(path, "", "GET", undefined, { "X-Customer-Context": "%ZZ" }))).status, 400);
  assert.equal((await GET(request(path, "", "GET", undefined, { "X-Customer-Context": "foreign" }))).status, 403);
  assert.equal((await PUT(request(path, "?addressId=" + id, "PUT", { ...change, unexpected: true }))).status, 400);
  const ambiguous = new Request(request(path, "?addressId=" + id, "PUT", change), {
    body: JSON.stringify(change).replace('"expectedVersion":0', '"expectedVersion":1,"expectedVersion":0'),
  });
  assert.equal((await PUT(ambiguous)).status, 400);
  assert.equal((await serviceability(request(servicePath, "?storeId=UPPER&addressId=" + id))).status, 400);
  f.changeIdentity({ ...session(), role: "merchant" });
  assert.equal((await GET(request())).status, 403);
  assert.equal(f.calls.length, 0);
  process.env.BTHWANI_ISOLATED_DSH_ORIGIN = f.identityOrigin;
  assert.equal((await GET(request())).status, 503);
  assert.equal(f.calls.length, 0);
});

test("uncertain write and mismatched receipt never become definitive rejections", async t => {
  const f = await owners(t);
  f.failNext(409, "UNRELATED");
  assert.deepEqual(await (await PUT(request(path, "?addressId=" + id, "PUT", change))).json(), { error: "OPERATION_RESULT_UNKNOWN" });
  f.failNext(404, "CITY_UNAVAILABLE");
  const rejected = await PUT(request(path, "?addressId=" + id, "PUT", change));
  assert.equal(rejected.status, 404);
  assert.deepEqual(await rejected.json(), { error: "CITY_UNAVAILABLE" });
  f.badReceipt();
  assert.deepEqual(await (await PUT(request(path, "?addressId=" + id, "PUT", change))).json(), { error: "OPERATION_RESULT_UNKNOWN" });
  f.revokeAfterWrite();
  const next = { ...change, expectedVersion: 1, label: "Updated" };
  assert.deepEqual(await (await PUT(request(path, "?addressId=" + id, "PUT", next))).json(), { error: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(f.row().version, 2);
  assert.equal((await GET(request())).status, 401);
  assert.equal(f.calls.length, 4);
});

test("browser requests use HttpOnly cookie boundary and bind Unicode actor and immutable write receipt", async t => {
  const f = await owners(t);
  const unicode = "fixture-\u0639\u0644\u064A";
  let current = session(unicode);
  f.changeIdentity(current);
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: { request: async (_name, _options, run) => run() } } });
  t.after(() => { if (original) Object.defineProperty(globalThis, "navigator", original); else delete globalThis.navigator; });
  const fetch = globalThis.fetch;
  let afterChange = false;
  const mutable = { ...change };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === "/api/customer-auth") return Response.json({ enabled: true, session: current, renewalRequired: false }, { headers: { "Cache-Control": "no-store" } });
    if (typeof url === "string" && (url.startsWith(path) || url.startsWith(servicePath))) {
      assert.equal(init.credentials, "same-origin");
      assert.equal(init.redirect, "error");
      assert.equal(init.cache, "no-store");
      assert.equal(init.headers["X-Customer-Context"], encodeURIComponent(unicode));
      assert.equal(init.headers.Authorization, undefined);
      const target = new URL(url, browser);
      const outgoing = request(target.pathname, target.search, init.method, init.body ? JSON.parse(init.body) : undefined, { ...init.headers, Cookie: customerCookieName(cookieOwner()) + "=" + token + "|" + encodeURIComponent(cookieOwner()) + "|" + encodeURIComponent(unicode) });
      if (init.method === "PUT") mutable.label = "Changed after dispatch";
      const reply = await (target.pathname === servicePath ? serviceability : init.method === "PUT" ? PUT : GET)(outgoing);
      if (target.pathname === servicePath) current = { ...current, sessionExpiresAt: new Date(Date.parse(current.sessionExpiresAt) - 30000).toISOString() };
      if (afterChange) current = session("other-customer");
      return reply;
    }
    return fetch(url, init);
  });
  assert.deepEqual((await readVerifiedAddresses(signal())).page, { actorId: unicode, items: [] });
  assert.deepEqual(await writeVerifiedAddress(unicode, id, mutable, signal()), { actorId: unicode, address, replay: false });
  assert.equal(f.row().label, "Home");
  assert.deepEqual((await readVerifiedAddress(signal(), unicode, id)).address, address);
  const beforeExpiry = Date.parse(current.sessionExpiresAt);
  const verifiedServiceability = await readVerifiedDeliveryServiceability(unicode, store, id, signal());
  assert.equal(verifiedServiceability.expiresAt, beforeExpiry - 30000);
  assert.equal(verifiedServiceability.value.status, "UNAVAILABLE");
  await assert.rejects(writeVerifiedAddress(unicode, id, { ...change, label: "Different" }, signal()), { status: 409, code: "ADDRESS_VERSION_CONFLICT" });
  afterChange = true;
  await assert.rejects(writeVerifiedAddress(unicode, id, { ...change, expectedVersion: 1 }, signal()), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(f.row().version, 2);
  await assert.rejects(readVerifiedAddresses(signal(), unicode), { code: "UNAUTHORIZED" });
  assert.equal(f.calls.length, 6);
});

test("native adapter uses original SDK with isolated native admission and rejects detached results", async t => {
  const f = await owners(t);
  const fetch = globalThis.fetch;
  const dsh = new URL(f.dshOrigin), identity = new URL(f.identityOrigin);
  const identityOrigin = "http://10.0.2.2:" + identity.port;
  const dshOrigin = "http://10.0.2.2:" + dsh.port;
  let current = session();
  let denyAfter = false, expireAfter = false;
  const binding = {
    platform: "android", isDevice: false, development: true, identityOrigin, dshOrigin,
    readAdmission: async () => ({ enabled: true, session: current }),
    async withRead(lifetime, run, expected) {
      if (current.actorId !== expected) return { kind: "signed-out" };
      let outcome;
      try { outcome = { value: await run(token) }; } catch (error) { outcome = { error }; }
      lifetime.throwIfAborted();
      if (denyAfter) return { kind: "signed-out" };
      if (expireAfter) return { kind: "unavailable" };
      if ("error" in outcome) throw outcome.error;
      const verifiedUntil = Date.parse(current.sessionExpiresAt) - (outcome.value.storeId === store ? 30000 : 0);
      return { kind: "ready", value: outcome.value, expiresAt: verifiedUntil };
    },
  };
  const api = createNativeAddressTransport(binding);
  const device = createNativeAddressTransport({ ...binding, isDevice: true });
  const otherPlatform = createNativeAddressTransport({ ...binding, platform: "ios" });
  const sameOwner = createNativeAddressTransport({ ...binding, dshOrigin: identityOrigin });
  const missingOwner = createNativeAddressTransport({ ...binding, dshOrigin: undefined });
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const parsed = new URL(url);
    assert.equal(parsed.origin, dshOrigin);
    return fetch(new URL(parsed.pathname + parsed.search, f.dshOrigin), init);
  });
  for (const denied of [device, otherPlatform, sameOwner, missingOwner]) {
    await assert.rejects(denied.readVerifiedAddresses(signal()), { code: "OWNER_UNAVAILABLE" });
  }
  await assert.rejects(api.readVerifiedAddress(signal(), actor, "invalid"), { code: "INVALID_REQUEST" });
  assert.equal(f.calls.length, 0);
  assert.deepEqual((await api.readVerifiedAddresses(signal())).page.items, []);
  assert.deepEqual(await api.writeVerifiedAddress(actor, id, change, signal()), { actorId: actor, address, replay: false });
  assert.deepEqual((await api.readVerifiedAddress(signal(), actor, id)).address, address);
  const beforeExpiry = Date.parse(current.sessionExpiresAt);
  const verifiedServiceability = await api.readVerifiedDeliveryServiceability(actor, store, id, signal());
  assert.equal(verifiedServiceability.expiresAt, beforeExpiry - 30000);
  assert.equal(verifiedServiceability.value.status, "UNAVAILABLE");
  await assert.rejects(api.writeVerifiedAddress(actor, id, { ...change, label: "Different" }, signal()), { code: "ADDRESS_VERSION_CONFLICT" });
  expireAfter = true;
  await assert.rejects(api.writeVerifiedAddress(actor, id, { ...change, label: "Different" }, signal()), { code: "OPERATION_RESULT_UNKNOWN" });
  expireAfter = false;
  denyAfter = true;
  await assert.rejects(api.writeVerifiedAddress(actor, id, { ...change, expectedVersion: 1 }, signal()), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(f.row().version, 2);
  denyAfter = false;
  current = session("other");
  await assert.rejects(api.readVerifiedAddresses(signal(), actor), { code: "UNAUTHORIZED" });
  assert.equal(f.calls.length, 7);
  await assert.rejects(sameOwner.readVerifiedAddresses(signal()), { code: "OWNER_UNAVAILABLE" });
  assert.equal(f.calls.length, 7);
});

test("abandoning the view after dispatch returns an unknown write without trusting delayed data", async () => {
  const controller = new AbortController();
  let dispatches = 0;
  const result = runAddressOperation(controller.signal, "save", async (_signal, dispatch) => {
    dispatch(); dispatches++;
    controller.abort();
    return "delayed-success";
  });
  await assert.rejects(result, { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(dispatches, 1);
});

test("Web address reads require independent current Identity after any owner response or failure", async t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: { request: async (_name, _options, run) => run() } } });
  t.after(() => { if (original) Object.defineProperty(globalThis, "navigator", original); else delete globalThis.navigator; });
  let current = session(), reply, reads = 0;
  t.mock.method(globalThis, "fetch", async url => {
    if (url === "/api/customer-auth") {
      reads++;
      return Response.json({ enabled: true, session: current, renewalRequired: false }, { headers: { "Cache-Control": "no-store" } });
    }
    if (reply instanceof Error) throw reply;
    return reply;
  });
  const response = (status, error) => Response.json({ error }, { status, headers: { "Cache-Control": "no-store" } });
  for (const failure of [response(401, "UNAUTHORIZED"), response(403, "FORBIDDEN"), response(503, "OWNER_UNAVAILABLE"),
    Response.json({ actorId: actor, items: [] }), new Error("network failure")]) {
    reply = failure;
    const before = reads;
    await assert.rejects(readVerifiedAddresses(signal(), actor), { code: "OWNER_UNAVAILABLE" });
    assert.equal(reads - before, 2);
  }
  reply = response(404, "ADDRESS_NOT_FOUND");
  await assert.rejects(readVerifiedAddresses(signal(), actor), { code: "OWNER_UNAVAILABLE" });
  reply = response(404, "ADDRESS_NOT_FOUND");
  await assert.rejects(readVerifiedAddress(signal(), actor, id), { status: 404, code: "ADDRESS_NOT_FOUND" });
  reply = response(409, "ADDRESS_VERSION_CONFLICT");
  await assert.rejects(writeVerifiedAddress(actor, id, change, signal()), { status: 409, code: "ADDRESS_VERSION_CONFLICT" });
});

test("native address reads distinguish Commerce refusal from actual Identity denial", async t => {
  const f = await owners(t);
  const originalFetch = globalThis.fetch;
  const identityOrigin = `http://10.0.2.2:${new URL(f.identityOrigin).port}`;
  const dshOrigin = `http://10.0.2.2:${new URL(f.dshOrigin).port}`;
  let revoked = false, readbacks = 0;
  const api = createNativeAddressTransport({
    platform: "android", isDevice: false, development: true, identityOrigin, dshOrigin,
    readAdmission: async () => ({ enabled: true, session: session() }),
    async withRead(lifetime, run) {
      let outcome;
      try { outcome = { value: await run(token) }; } catch (error) { outcome = { error }; }
      lifetime.throwIfAborted();
      readbacks++;
      if (revoked) return { kind: "signed-out" };
      if ("error" in outcome) throw outcome.error;
      return { kind: "ready", value: outcome.value, expiresAt: Date.now() + 5000 };
    },
  });
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const parsed = new URL(url);
    assert.equal(parsed.origin, dshOrigin);
    return originalFetch(new URL(parsed.pathname + parsed.search, f.dshOrigin), init);
  });
  for (const status of [401, 403]) {
    f.failNext(status, "UNAUTHORIZED_OR_OWNER_UNAVAILABLE");
    await assert.rejects(api.readVerifiedAddresses(signal(), actor), { code: "OWNER_UNAVAILABLE" });
  }
  await assert.rejects(api.readVerifiedAddress(signal(), actor, id), { status: 404, code: "ADDRESS_NOT_FOUND" });
  f.failNext(409, "ADDRESS_VERSION_CONFLICT");
  await assert.rejects(api.writeVerifiedAddress(actor, id, change, signal()), { code: "ADDRESS_VERSION_CONFLICT" });
  revoked = true;
  f.failNext(401, "UNAUTHORIZED_OR_OWNER_UNAVAILABLE");
  await assert.rejects(api.readVerifiedAddresses(signal(), actor), { code: "UNAUTHORIZED" });
  assert.equal(readbacks, 5);
});

test("address BFF keeps Identity and operation-specific Commerce refusals separate", async t => {
  const f = await owners(t);
  for (const origin of [undefined, "https://127.0.0.1:18102", "http://127.0.0.1:99999", "http://127.0.0.1:18102"]) {
    if (origin === undefined) delete process.env.BTHWANI_ISOLATED_DSH_ORIGIN;
    else process.env.BTHWANI_ISOLATED_DSH_ORIGIN = origin;
    assert.equal((await GET(request())).status, 503);
  }
  process.env.BTHWANI_ISOLATED_DSH_ORIGIN = f.dshOrigin;
  assert.equal((await GET(request(path, "", "GET", undefined, { Cookie: customerCookieName(cookieOwner()) + "=invalid" }))).status, 400);
  assert.equal((await GET(request(path, "", "GET", undefined, { "Content-Length": "1" }))).status, 400);
  assert.equal((await PUT(request(path, "?addressId=bad", "PUT", change))).status, 400);
  assert.equal(f.calls.length, 0);
  for (const status of [401, 403]) {
    f.failNext(status, "UNAUTHORIZED_OR_OWNER_UNAVAILABLE");
    assert.deepEqual(await (await GET(request())).json(), { error: "OWNER_UNAVAILABLE" });
  }
  f.failNext(400, "INVALID_REQUEST");
  assert.deepEqual(await (await GET(request())).json(), { error: "INVALID_REQUEST" });
  f.failNext(404, "ADDRESS_NOT_FOUND");
  assert.deepEqual(await (await GET(request())).json(), { error: "OWNER_UNAVAILABLE" });
  f.changeAfterExchange(session("foreign"));
  assert.deepEqual(await (await GET(request())).json(), { error: "UNAUTHORIZED" });
  f.failIdentity(401, "UNRELATED");
  assert.deepEqual(await (await GET(request())).json(), { error: "OWNER_UNAVAILABLE" });
  f.failIdentity(401, "UNAUTHORIZED");
  assert.deepEqual(await (await GET(request())).json(), { error: "UNAUTHORIZED" });
});

test("native address operation admission rejects detached results and invalid inputs without dispatch", async () => {
  let current = session(), enabled = true, failure, result = { kind: "unavailable" }, calls = 0;
  const config = { platform: "android", isDevice: false, development: true, identityOrigin: "http://10.0.2.2:18121", dshOrigin: "http://10.0.2.2:18122",
    readAdmission: async () => {
      if (failure) throw failure;
      return { enabled, session: current };
    },
    withRead: async () => { calls++; return result; },
  };
  const api = createNativeAddressTransport(config);
  for (const error of [new IdentityClientError(401, "UNAUTHORIZED"), new IdentityClientError(403, "FORBIDDEN")]) {
    failure = error;
    await assert.rejects(api.verifyAddressSession(signal()), { code: "UNAUTHORIZED" });
  }
  for (const error of [new IdentityClientError(401, "OTHER"), new Error("transport")]) {
    failure = error;
    await assert.rejects(api.verifyAddressSession(signal()), { code: "OWNER_UNAVAILABLE" });
  }
  failure = undefined;
  enabled = false;
  await assert.rejects(api.verifyAddressSession(signal()), { code: "OWNER_UNAVAILABLE" });
  enabled = true;
  for (const invalid of [null, { ...session(), role: "merchant" }, { ...session(), sessionExpiresAt: new Date(0).toISOString() }]) {
    current = invalid;
    await assert.rejects(api.verifyAddressSession(signal()), { code: "UNAUTHORIZED" });
  }
  current = session();
  assert.equal((await api.verifyAddressSession(signal(), actor)).actorId, actor);
  await assert.rejects(api.readVerifiedAddresses(signal(), actor, "bad"), { code: "INVALID_REQUEST" });
  await assert.rejects(api.writeVerifiedAddress(actor, "bad", change, signal()), { code: "INVALID_REQUEST" });
  await assert.rejects(api.writeVerifiedAddress(actor, id, { ...change, latitude: 100 }, signal()), { code: "INVALID_REQUEST" });
  await assert.rejects(api.readVerifiedDeliveryServiceability(actor, "UPPER", id, signal()), { code: "INVALID_REQUEST" });
  await assert.rejects(api.readVerifiedDeliveryServiceability(actor, store, "bad", signal()), { code: "INVALID_REQUEST" });
  const malformed = createNativeAddressTransport({ ...config, identityOrigin: "http://10.0.2.2:99999" });
  await assert.rejects(malformed.readVerifiedAddresses(signal()), { code: "OWNER_UNAVAILABLE" });
  assert.equal(calls, 0);
  await assert.rejects(api.readVerifiedAddresses(signal()), { code: "OWNER_UNAVAILABLE" });
  result = { kind: "ready", value: { actorId: actor, items: [] }, expiresAt: 0 };
  await assert.rejects(api.readVerifiedAddresses(signal()), { code: "UNAUTHORIZED" });
  result = { kind: "ready", value: { actorId: "foreign", items: [] }, expiresAt: Date.now() + 5000 };
  await assert.rejects(api.readVerifiedAddresses(signal()), { code: "OWNER_UNAVAILABLE" });
  assert.equal(calls, 3);
});

test("Web address admission preserves only verified operation-specific receipts", async t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: { request: async (_name, _options, run) => run() } } });
  t.after(() => { if (original) Object.defineProperty(globalThis, "navigator", original); else delete globalThis.navigator; });
  let current = session(), reply, calls = 0;
  const response = (body, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
  t.mock.method(globalThis, "fetch", async url => {
    if (url === "/api/customer-auth") return response({ enabled: true, session: current, renewalRequired: false });
    calls++;
    return reply;
  });
  assert.equal((await verifyAddressSession(signal(), actor)).actorId, actor);
  await assert.rejects(readVerifiedAddresses(signal(), actor, "bad"), { code: "INVALID_REQUEST" });
  await assert.rejects(readVerifiedAddress(signal(), actor, "bad"), { code: "INVALID_REQUEST" });
  await assert.rejects(writeVerifiedAddress(actor, id, { ...change, latitude: 100 }, signal()), { code: "INVALID_REQUEST" });
  await assert.rejects(readVerifiedDeliveryServiceability(actor, "UPPER", id, signal()), { code: "INVALID_REQUEST" });
  await assert.rejects(readVerifiedDeliveryServiceability(actor, store, "bad", signal()), { code: "INVALID_REQUEST" });
  assert.equal(calls, 0);
  reply = response({ actorId: actor, items: [] });
  assert.deepEqual((await readVerifiedAddresses(signal(), actor, id)).page.items, []);
  for (const body of [null, [], { error: "INVALID_REQUEST", extra: true }, { error: 1 }]) {
    reply = response(body, 400);
    await assert.rejects(readVerifiedAddresses(signal(), actor), { code: "OWNER_UNAVAILABLE" });
  }
  reply = response({ error: "INVALID_REQUEST" }, 400);
  await assert.rejects(readVerifiedAddresses(signal(), actor), { code: "INVALID_REQUEST" });
  reply = response({ actorId: "foreign", items: [] });
  await assert.rejects(readVerifiedAddresses(signal(), actor), { code: "OWNER_UNAVAILABLE" });
  reply = response({ error: "CITY_UNAVAILABLE" }, 404);
  await assert.rejects(writeVerifiedAddress(actor, id, change, signal()), { code: "CITY_UNAVAILABLE" });
  reply = response({ error: "UNAUTHORIZED" }, 401);
  await assert.rejects(writeVerifiedAddress(actor, id, change, signal()), { code: "OPERATION_RESULT_UNKNOWN" });
  current = null;
  await assert.rejects(verifyAddressSession(signal()), { code: "UNAUTHORIZED" });
  assert.equal(calls, 9);
});

test("address Web boundary accepts full contracted escaped Unicode without owner field loss", async t => {
  const f = await owners(t);
  const value = { ...change, label: "\u{1f600}".repeat(80), details: "\u{1f600}".repeat(300) };
  const raw = JSON.stringify(value).replaceAll("\u{1f600}", "\\ud83d\\ude00");
  assert.ok(Buffer.byteLength(raw) > 4096);
  const send = body => PUT(new Request(request(path, "?addressId=" + id, "PUT", change), { body }));
  const response = await send(raw);
  assert.equal(response.status, 200);
  assert.equal(f.row().label, value.label);
  assert.equal(f.row().details, value.details);
  assert.equal((await send(raw.padEnd(8192, " "))).status, 200);
  for (const invalid of [raw.padEnd(8193, " "), raw.replace('"label":"', '"label":"a'), raw.replace("\\ud83d\\ude00", "\\ud800")]) {
    assert.equal((await send(invalid)).status, 400);
  }
  assert.equal(f.calls.length, 2);
});

test("Web address reads admit a full contracted page without relaxing smaller operations", async t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: { request: async (_name, _options, run) => run() } } });
  t.after(() => { if (original) Object.defineProperty(globalThis, "navigator", original); else delete globalThis.navigator; });
  const items = Array.from({ length: 20 }, (_, i) => ({
    ...address, id: "addr-" + (i + 1).toString(16).padStart(32, "0"), cityId: "a".repeat(64),
    label: "\u{1f600}".repeat(80), details: "\u{1f600}".repeat(300), version: Number.MAX_SAFE_INTEGER,
  }));
  const full = { actorId: actor, items, nextCursor: items.at(-1).id };
  const raw = JSON.stringify(full);
  assert.ok(Buffer.byteLength(raw) > 32768);
  let body = raw;
  let status = 200;
  t.mock.method(globalThis, "fetch", async url => {
    const headers = { "Content-Type": "application/json", "Cache-Control": "no-store" };
    if (url === "/api/customer-auth") return Response.json({ enabled: true, session: session(), renewalRequired: false }, { headers });
    return new Response(body, { headers, status });
  });
  assert.deepEqual((await readVerifiedAddresses(signal(), actor)).page, full);
  body = JSON.stringify(full).replaceAll("\u{1f600}", "\\ud83d\\ude00").padEnd(128 * 1024, " ");
  assert.deepEqual((await readVerifiedAddresses(signal(), actor)).page, full);
  body += " ";
  await assert.rejects(readVerifiedAddresses(signal(), actor), { code: "OWNER_UNAVAILABLE" });
  body = JSON.stringify({ actorId: actor, address }).padEnd(32769, " ");
  await assert.rejects(readVerifiedAddress(signal(), actor, id), { code: "OWNER_UNAVAILABLE" });
  status = 400;
  body = JSON.stringify({ error: "INVALID_REQUEST" }).padEnd(32769, " ");
  await assert.rejects(readVerifiedAddresses(signal(), actor), { code: "OWNER_UNAVAILABLE" });
});

test("direct address list, detail, serviceability and save bind the initiating browser family", async t => {
  const old = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://customer.bthwani.localhost:8081" } });
  t.after(() => old ? Object.defineProperty(globalThis, "location", old) : Reflect.deleteProperty(globalThis, "location"));
  const identity = "http://identity.bthwani.localhost:3211/v1/browser/sessions/";
  const dsh = "http://dsh.bthwani.localhost:3212";
  const family = "12345678-1234-4234-8234-123456789abc";
  const replacement = "12345678-1234-4234-8234-123456789abd";
  const grant = Buffer.alloc(68, 7).toString("base64url");
  const principal = session();
  const calls = [];
  let current = family, mode = "ready", observations = 0;
  const reply = (value, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.ok(!url.startsWith("/api/"), "direct address reached a BFF");
    if (url === identity + "current") {
      observations++;
      return reply({ enabled: true, renewalRequired: current === replacement, familyId: current, session: principal });
    }
    if (url === identity + "owner-grant") {
      assert.equal(init.headers["X-Session-Context"], "customer:" + actor + ":" + family);
      return reply({ grant, expiresAt: new Date(Date.now() + 15000).toISOString() });
    }
    assert.equal(init.credentials, "omit");
    assert.equal(init.headers.Authorization, "Bearer " + grant);
    calls.push([url, init.method]);
    if (mode === "network") throw new Error("synthetic lost response");
    if (mode === "denied") return reply({ error: "UNAUTHORIZED_OR_OWNER_UNAVAILABLE" }, 401);
    if (mode === "replaced-read") current = replacement;
    if (url === dsh + "/v1/addresses") return reply({ actorId: actor, items: [address] });
    if (url === dsh + "/v1/carts/" + store + "/serviceability?addressId=" + id)
      return reply({ actorId: actor, storeId: store, addressId: id, status: "UNAVAILABLE" });
    assert.equal(url, dsh + "/v1/addresses/" + id);
    if (init.method === "PUT") {
      assert.deepEqual(JSON.parse(init.body), change);
      if (mode === "conflict") return reply({ error: "ADDRESS_VERSION_CONFLICT" }, 409);
      if (mode === "replaced") current = replacement;
      return reply({ actorId: actor, address, replay: false });
    }
    return reply({ actorId: actor, address });
  });
  const list = await readVerifiedAddresses(signal());
  assert.equal(list.familyId, family);
  assert.deepEqual(list.page.items, [address]);
  assert.deepEqual((await readVerifiedAddress(signal(), actor, id, family)).address, address);
  const beforeVerification = observations;
  await assert.rejects(verifyAddressSession(signal(), actor, undefined), { code: "UNAUTHORIZED" });
  assert.equal(observations, beforeVerification, "unbound checkout must not observe or renew Identity");
  assert.equal((await verifyAddressSession(signal(), actor, family)).familyId, family);
  assert.equal(observations, beforeVerification + 1, "checkout verifies the initiating family without renewal");
  assert.equal((await readVerifiedDeliveryServiceability(actor, store, id, signal(), family)).value.status, "UNAVAILABLE");
  assert.deepEqual(await writeVerifiedAddress(actor, id, change, signal(), family), { actorId: actor, address, replay: false });
  let before = observations;
  mode = "conflict";
  await assert.rejects(writeVerifiedAddress(actor, id, change, signal(), family), { code: "ADDRESS_VERSION_CONFLICT" });
  assert.equal(observations - before, 3, "one renewal, one grant admission, one SDK settlement");
  before = observations;
  mode = "denied";
  await assert.rejects(readVerifiedAddress(signal(), actor, id, family), { code: "OWNER_UNAVAILABLE" });
  assert.equal(observations - before, 3, "DSH denial does not trigger another Identity observation");
  before = observations;
  await assert.rejects(writeVerifiedAddress(actor, id, change, signal(), family), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(observations - before, 3, "owner denial cannot clear a dispatched write");
  before = observations;
  mode = "network";
  await assert.rejects(writeVerifiedAddress(actor, id, change, signal(), family), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(observations - before, 3, "uncertain write is settled only once");
  before = observations;
  mode = "replaced-read";
  await assert.rejects(readVerifiedAddresses(signal(), actor, undefined, family), { code: "UNAUTHORIZED" });
  assert.equal(observations - before, 3, "SDK detects replacement without another observation");
  current = family;
  before = observations;
  mode = "replaced";
  await assert.rejects(writeVerifiedAddress(actor, id, change, signal(), family), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(observations - before, 3, "replacement after dispatch cannot convert unknown write into rejection");
  const count = calls.length;
  await assert.rejects(verifyAddressSession(signal(), actor, family), { code: "UNAUTHORIZED" });
  await assert.rejects(readVerifiedAddresses(signal(), actor, undefined, family), { code: "UNAUTHORIZED" });
  await assert.rejects(writeVerifiedAddress(actor, id, change, signal(), family), { code: "UNAUTHORIZED" });
  assert.equal(calls.length, count);
});

test("address lifetime refuses late dispatch and late receipt before timer callback", async t => {
  let now = 100;
  t.mock.method(performance, "now", () => now);
  await assert.rejects(runAddressOperation(signal(), "save", async (_signal, dispatch) => {
    now += 15000;
    dispatch();
    assert.fail("late address mutation dispatched");
  }), { code: "OWNER_UNAVAILABLE" });
  now = 100;
  await assert.rejects(runAddressOperation(signal(), "save", async (_signal, dispatch) => {
    dispatch();
    now += 15000;
    return { actorId: actor, address, replay: false };
  }), { code: "OPERATION_RESULT_UNKNOWN" });
});
