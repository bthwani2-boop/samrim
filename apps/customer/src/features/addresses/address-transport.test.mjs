import assert from "node:assert/strict";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { identityOperations } from "@bthwani/identity";
import { GET, PUT } from "../../../app/api/customer-auth/addresses+api.ts";
import { GET as serviceability } from "../../../app/api/customer-auth/serviceability+api.ts";
import { customerCookieName } from "../access/customer-session-cookie.ts";
import { runAddressOperation } from "./address-session.ts";
import { readVerifiedAddress, readVerifiedAddresses, readVerifiedDeliveryServiceability, writeVerifiedAddress } from "./address-transport.web.ts";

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
    Cookie: customerCookieName + "=" + token, "X-Customer-Context": encodeURIComponent(actor),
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
  let revokeAfterWrite = false;
  let nextFailure = null;
  let row = null;
  let badReceipt = false;
  const calls = [];
  const identityOrigin = await listen(t, (req, res) => {
    assert.equal(req.url, identityOperations.getVerifiedIdentitySession.path);
    assert.equal(req.headers.authorization, "Bearer " + token);
    return revoked ? json(res, 401, { code: "UNAUTHORIZED" }) : json(res, 200, identity);
  });
  const dshOrigin = await listen(t, async (req, res) => {
    assert.equal(req.headers.authorization, "Bearer " + token);
    calls.push([req.method, req.url]);
    if (nextFailure) {
      const { status, code } = nextFailure;
      nextFailure = null;
      return json(res, status, { code });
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
    if (req.method === "GET") return row ? json(res, 200, { actorId, address: row }) : json(res, 404, { code: "ADDRESS_NOT_FOUND" });
    assert.equal(req.method, "PUT");
    let data = "";
    for await (const chunk of req) data += chunk;
    const { expectedVersion, ...command } = JSON.parse(data);
    const proposed = { id, ...command, version: expectedVersion + 1 };
    const replay = JSON.stringify(row) === JSON.stringify(proposed);
    if (!replay && (row?.version ?? 0) !== expectedVersion) return json(res, 409, { code: "ADDRESS_VERSION_CONFLICT" });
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
      const outgoing = request(target.pathname, target.search, init.method, init.body ? JSON.parse(init.body) : undefined, init.headers);
      if (init.method === "PUT") mutable.label = "Changed after dispatch";
      const reply = await (target.pathname === servicePath ? serviceability : init.method === "PUT" ? PUT : GET)(outgoing);
      if (afterChange) current = session("other-customer");
      return reply;
    }
    return fetch(url, init);
  });
  assert.deepEqual((await readVerifiedAddresses(signal())).page, { actorId: unicode, items: [] });
  assert.deepEqual(await writeVerifiedAddress(unicode, id, mutable, signal()), { actorId: unicode, address, replay: false });
  assert.equal(f.row().label, "Home");
  assert.deepEqual((await readVerifiedAddress(signal(), unicode, id)).address, address);
  assert.equal((await readVerifiedDeliveryServiceability(unicode, store, id, signal())).status, "UNAVAILABLE");
  await assert.rejects(writeVerifiedAddress(unicode, id, { ...change, label: "Different" }, signal()), { status: 409, code: "ADDRESS_VERSION_CONFLICT" });
  afterChange = true;
  await assert.rejects(writeVerifiedAddress(unicode, id, { ...change, expectedVersion: 1 }, signal()), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(f.row().version, 2);
  await assert.rejects(readVerifiedAddresses(signal(), unicode), { code: "UNAUTHORIZED" });
  assert.equal(f.calls.length, 6);
});

test("native adapter uses original SDK with isolated emulator admission and rejects detached results", async t => {
  const f = await owners(t);
  const fetch = globalThis.fetch;
  const dsh = new URL(f.dshOrigin), identity = new URL(f.identityOrigin);
  const keys = ["EXPO_PUBLIC_BTHWANI_ISOLATED_IDENTITY_ORIGIN", "EXPO_PUBLIC_BTHWANI_ISOLATED_DSH_ORIGIN"];
  const previous = keys.map(key => process.env[key]);
  process.env[keys[0]] = "http://10.0.2.2:" + identity.port;
  process.env[keys[1]] = "http://10.0.2.2:" + dsh.port;
  t.after(() => keys.forEach((key, i) => { if (previous[i] === undefined) delete process.env[key]; else process.env[key] = previous[i]; }));
  let current = session();
  let denyAfter = false, expireAfter = false, physical = false;
  const fixtureKey = Symbol.for("bthwani.customer.address.native.test");
  globalThis[fixtureKey] = {
    readCustomerAdmission: async () => ({ enabled: true, session: current }),
    async withVerifiedNativeCustomerRead(lifetime, run, expected) {
      if (current.actorId !== expected) return { kind: "signed-out" };
      const value = await run(token);
      lifetime.throwIfAborted();
      return denyAfter ? { kind: "signed-out" } : { kind: "ready", value, expiresAt: expireAfter ? 0 : Date.parse(current.sessionExpiresAt) };
    },
  };
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.includes("address-transport.ts?native-fixture=")) {
        const sessionSource = "const fixture=globalThis[Symbol.for('bthwani.customer.address.native.test')]; export const readCustomerAdmission=fixture.readCustomerAdmission; export const withVerifiedNativeCustomerRead=fixture.withVerifiedNativeCustomerRead;";
        const source = specifier === "expo-device" ? "export const isDevice=" + physical + ";"
          : specifier === "react-native" ? "export const Platform={OS:'android'};"
            : specifier === "../access/customer-session-transport" ? sessionSource : null;
        if (source !== null) return { url: "data:text/javascript," + encodeURIComponent(source) + "#" + physical, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
  let api, device;
  try {
    api = await import("./address-transport.ts?native-fixture=emulator");
    physical = true;
    device = await import("./address-transport.ts?native-fixture=device");
  } finally { hooks.deregister(); delete globalThis[fixtureKey]; }
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const parsed = new URL(url);
    assert.equal(parsed.origin, process.env[keys[1]]);
    return fetch(new URL(parsed.pathname + parsed.search, f.dshOrigin), init);
  });
  await assert.rejects(device.readVerifiedAddresses(signal()), { code: "OWNER_UNAVAILABLE" });
  await assert.rejects(api.readVerifiedAddress(signal(), actor, "invalid"), { code: "INVALID_REQUEST" });
  assert.equal(f.calls.length, 0);
  assert.deepEqual((await api.readVerifiedAddresses(signal())).page.items, []);
  assert.deepEqual(await api.writeVerifiedAddress(actor, id, change, signal()), { actorId: actor, address, replay: false });
  assert.deepEqual((await api.readVerifiedAddress(signal(), actor, id)).address, address);
  assert.equal((await api.readVerifiedDeliveryServiceability(actor, store, id, signal())).status, "UNAVAILABLE");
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
  process.env[keys[1]] = process.env[keys[0]];
  await assert.rejects(api.readVerifiedAddresses(signal()), { code: "OWNER_UNAVAILABLE" });
  assert.equal(f.calls.length, 7);
});

test("abandoning the view after dispatch returns an unknown write without trusting delayed data", async () => {
  const controller = new AbortController();
  let dispatches = 0;
  const result = runAddressOperation(controller.signal, true, async (_signal, dispatch) => {
    dispatch(); dispatches++;
    controller.abort();
    return "delayed-success";
  });
  await assert.rejects(result, { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(dispatches, 1);
});
