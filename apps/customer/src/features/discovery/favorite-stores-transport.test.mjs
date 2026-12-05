import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { IdentityClientError, identityOperations } from "@bthwani/identity";
import { GET, PUT } from "../../../app/api/customer-auth/favorite-stores+api.ts";
import { customerCookieName } from "../access/customer-session-cookie.ts";
import { createNativeFavoriteStores } from "./favorite-stores-session.ts";
import { createFavoriteStoresTransport } from "./favorite-stores-transport.web.ts";

const cookieOwner = () => process.env.BTHWANI_ISOLATED_IDENTITY_ORIGIN ?? "http://127.0.0.1:18102";
const browser = "http://localhost:18101";
const path = "/api/customer-auth/favorite-stores";
const actorId = "synthetic-customer";
const token = Buffer.alloc(32, 7).toString("base64url");
const session = () => ({ actorId, role: "customer", sessionExpiresAt: new Date(Date.now() + 600000).toISOString() });
const signal = () => AbortSignal.timeout(5000);
const ownerPath = "/v1/customers/me/favorite-stores";
function request(query = "", method = "GET", overrides = {}) {
  return new Request(browser + path + query, { method, headers: {
    Host: new URL(browser).host, "Sec-Fetch-Site": "same-origin",
    Cookie: `${customerCookieName(cookieOwner())}=${token}|${encodeURIComponent(cookieOwner())}|${encodeURIComponent(actorId)}`, "X-Customer-Context": actorId,
    ...(method === "PUT" ? { Origin: browser } : {}), ...overrides,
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
async function owners(t, activeActor = actorId) {
  let identity = { ...session(), actorId: activeActor };
  let revoked = false;
  let revokeOnMutation = false;
  let mismatch = false;
  let outage = false;
  let refusal;
  let identityReads = 0;
  let afterExchange;
  let identityFailure;
  const values = new Set();
  const calls = [];
  const identityOrigin = await listen(t, (req, res) => {
    assert.equal(req.url, identityOperations.getVerifiedIdentitySession.path);
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    identityReads++;
    if (identityFailure?.status === 401 || revoked) res.setHeader("WWW-Authenticate", 'Bearer realm="identity"');
    if (identityFailure) return json(res, identityFailure.status, { error: identityFailure.code });
    if (revoked) return json(res, 401, { error: "UNAUTHORIZED" });
    return json(res, 200, identity);
  });
  const dshOrigin = await listen(t, async (req, res) => {
    calls.push([req.method, req.url]);
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    afterExchange?.();
    if (refusal) return json(res, refusal, { error: "UNAUTHORIZED_OR_OWNER_UNAVAILABLE" });
    if (outage) return json(res, 503, { error: "OWNER_UNAVAILABLE" });
    const url = new URL(req.url, "http://localhost");
    const current = mismatch ? "foreign-customer" : activeActor;
    if (url.pathname === ownerPath) {
      const after = url.searchParams.get("after") ?? "";
      const ids = [...values].sort().filter(id => id > after);
      return json(res, 200, { actorId: current, storeIds: ids.slice(0, 20),
        ...(ids.length > 20 ? { nextCursor: ids[19] } : {}) });
    }
    assert.equal(url.pathname, `${ownerPath}/store-a`);
    if (req.method === "PUT") {
      let data = "";
      for await (const chunk of req) data += chunk;
      const body = JSON.parse(data);
      assert.equal(typeof body.favorite, "boolean");
      assert.deepEqual(Object.keys(body), ["favorite"]);
      if (body.favorite) values.add("store-a"); else values.delete("store-a");
      if (revokeOnMutation) revoked = true;
    }
    return json(res, 200, { actorId: current, storeId: "store-a", favorite: values.has("store-a") });
  });
  const config = {
    BTHWANI_ISOLATED_TEST_MODE: "true", BTHWANI_ISOLATED_CUSTOMER_WEB_ORIGIN: browser,
    BTHWANI_ISOLATED_IDENTITY_ORIGIN: identityOrigin, BTHWANI_ISOLATED_DSH_ORIGIN: dshOrigin,
  };
  const old = Object.fromEntries(Object.keys(config).map(k => [k, process.env[k]]));
  Object.assign(process.env, config);
  t.after(() => { for (const [k,v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  return { calls, values, identityOrigin, dshOrigin, revoke: () => { revoked = true; },
    revokeOnMutation: () => { revokeOnMutation = true; },
    wrongRole: () => { identity = { ...session(), role: "merchant" }; },
    mismatch: () => { mismatch = true; }, outage: v => { outage = v; },
    refuse: status => { refusal = status; }, identityReads: () => identityReads,
    changeAfterExchange: value => { afterExchange = () => { identity = value; }; },
    identityFailure: (status, code) => { identityFailure = { status, code }; } };
}

test("favorite route uses actual SDK HTTP requests for list, detail, convergent PUT and removal", async t => {
  const f = await owners(t);
  assert.deepEqual(await (await GET(request())).json(), { actorId, storeIds: [] });
  for (let i = 0; i < 2; i++) {
    const reply = await PUT(request("?storeId=store-a&favorite=true", "PUT"));
    assert.equal(reply.status, 200);
    assert.equal(reply.headers.get("Cache-Control"), "no-store");
    assert.equal(reply.headers.get("Set-Cookie"), null);
    assert.deepEqual(await reply.json(), { actorId, storeId: "store-a", favorite: true });
  }
  assert.deepEqual(await (await GET(request("?storeId=store-a"))).json(), { actorId, storeId: "store-a", favorite: true });
  for (let i = 0; i < 21; i++) f.values.add(`store-b${String(i).padStart(2, "0")}`);
  const page = await (await GET(request())).json();
  assert.equal(page.storeIds.length, 20);
  assert.equal(page.nextCursor, page.storeIds[19]);
  assert.deepEqual((await (await GET(request(`?after=${page.nextCursor}`))).json()).storeIds, ["store-b19", "store-b20"]);
  assert.equal((await PUT(request("?storeId=store-a&favorite=false", "PUT"))).status, 200);
  assert.equal(f.values.has("store-a"), false);
  assert.equal(f.calls.length, 7);
});

test("favorite route denies malformed selectors, spoofed context and foreign requests before DSH", async t => {
  const f = await owners(t);
  for (const query of ["?actorId=foreign", "?storeId=a&storeId=b", "?after=a&storeId=b", "?favorite=true", "?after=UPPER"]) {
    assert.equal((await GET(request(query))).status, 400);
  }
  for (const headers of [{ Origin: "http://foreign.invalid" }, { "Sec-Fetch-Site": "cross-site" }, { "X-Actor-Id": "other" }, { Host: "foreign.invalid" }]) {
    assert.equal((await PUT(request("?storeId=store-a&favorite=true", "PUT", headers))).status, 403);
  }
  assert.equal((await GET(request("", "GET", { "X-Customer-Context": "foreign" }))).status, 403);
  assert.equal((await GET(request("", "GET", { Cookie: "" }))).status, 401);
  assert.equal((await PUT(request("?storeId=store-a&favorite=1", "PUT"))).status, 400);
  f.wrongRole();
  assert.equal((await GET(request())).status, 403);
  assert.equal(f.calls.length, 0);
  process.env.BTHWANI_ISOLATED_DSH_ORIGIN = f.identityOrigin;
  assert.equal((await GET(request())).status, 503);
  assert.equal(f.calls.length, 0);
});

test("favorite read refuses foreign receipts and handles owner outage without invented state", async t => {
  const f = await owners(t);
  f.outage(true);
  assert.equal((await GET(request())).status, 503);
  f.outage(false);
  assert.equal((await GET(request())).status, 200);
  f.mismatch();
  assert.equal((await GET(request())).status, 503);
  f.revoke();
  assert.equal((await GET(request())).status, 401);
  assert.equal(f.calls.length, 3);
});

test("revocation after a dispatched favorite mutation yields unknown result, not success or retry", async t => {
  const f = await owners(t);
  f.revokeOnMutation();
  const reply = await PUT(request("?storeId=store-a&favorite=true", "PUT"));
  assert.equal(reply.status, 503);
  assert.deepEqual(await reply.json(), { error: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(f.values.has("store-a"), true);
  assert.equal((await GET(request())).status, 401);
  assert.equal(f.calls.length, 1);
});

test("browser adapter binds actor, uses same-origin cookie requests and discards changed sessions", async t => {
  const { readFavoriteStore, readFavoriteStores, writeFavoriteStore } = createFavoriteStoresTransport();
  const f = await owners(t);
  let current = session();
  let changeAfter = false;
  const lock = { request: async (_name, _options, run) => run() };
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: lock } });
  t.after(() => { if (original) Object.defineProperty(globalThis, "navigator", original); else delete globalThis.navigator; });
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === "/api/customer-auth") return Response.json({ enabled: true, session: current, renewalRequired: false },
      { headers: { "Cache-Control": "no-store" } });
    if (typeof url === "string" && url.startsWith(path)) {
      assert.equal(init.credentials, "same-origin");
      assert.equal(init.redirect, "error");
      assert.equal(init.cache, "no-store");
      assert.deepEqual(init.headers, { "X-Customer-Context": actorId });
      const reply = await (init.method === "PUT" ? PUT : GET)(request(url.slice(path.length), init.method, init.headers));
      if (changeAfter) current = { ...session(), actorId: "new-customer" };
      return reply;
    }
    return fetch(url, init);
  });
  assert.deepEqual((await readFavoriteStores(signal())).value, { actorId, storeIds: [] });
  assert.equal((await writeFavoriteStore(signal(), actorId, "store-a", true)).value.favorite, true);
  assert.equal((await readFavoriteStore(signal(), "store-a", actorId)).value.favorite, true);
  changeAfter = true;
  await assert.rejects(writeFavoriteStore(signal(), actorId, "store-a", false), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(f.values.has("store-a"), false);
  await assert.rejects(readFavoriteStore(signal(), "store-a", actorId), { code: "UNAUTHORIZED" });
  assert.equal(f.calls.length, 4);
});


test("native adapter uses the canonical SDK, denies the emulator alias on physical devices and requires readback after uncertainty", async t => {
  const f = await owners(t);
  const originalFetch = globalThis.fetch;
  const target = new URL(f.dshOrigin);
  const identity = new URL(f.identityOrigin);
  let current = session();
  let denyAfter = false;
  let shorterExpiry;
  const config = {
    platform: "android", isDevice: false, development: true,
    identityOrigin: `http://10.0.2.2:${identity.port}`,
    dshOrigin: `http://10.0.2.2:${target.port}`,
  };
  const dependencies = {
    configuration: () => config,
    readAdmission: async () => ({ enabled: true, session: current }),
    async withRead(lifetime, run, expected) {
      if (current.actorId !== expected) return { kind: "signed-out" };
      const value = await run(token);
      lifetime.throwIfAborted();
      if (denyAfter) return { kind: "signed-out" };
      return { kind: "ready", value, expiresAt: shorterExpiry ?? Date.parse(current.sessionExpiresAt) };
    },
  };
  const api = createNativeFavoriteStores(dependencies);
  const physical = createNativeFavoriteStores({ ...dependencies, configuration: () => ({ ...config, isDevice: true }) });
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const parsed = new URL(url);
    assert.equal(parsed.origin, config.dshOrigin);
    return originalFetch(new URL(parsed.pathname + parsed.search, f.dshOrigin), init);
  });
  await assert.rejects(physical.readFavoriteStores(signal()), { code: "OWNER_UNAVAILABLE" });
  assert.equal(f.calls.length, 0);
  assert.deepEqual((await api.readFavoriteStores(signal())).value, { actorId, storeIds: [] });
  assert.equal((await api.writeFavoriteStore(signal(), actorId, "store-a", true)).value.favorite, true);
  shorterExpiry = Date.now() + 1000;
  const read = await api.readFavoriteStore(signal(), "store-a", actorId);
  assert.equal(read.value.favorite, true);
  assert.equal(read.expiresAt, shorterExpiry);
  shorterExpiry = undefined;
  denyAfter = true;
  await assert.rejects(api.writeFavoriteStore(signal(), actorId, "store-a", false), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(f.values.has("store-a"), false);
  denyAfter = false;
  assert.equal((await api.readFavoriteStore(signal(), "store-a", actorId)).value.favorite, false);
  current = { ...session(), actorId: "different" };
  await assert.rejects(api.writeFavoriteStore(signal(), actorId, "store-a", true), { code: "UNAUTHORIZED" });
  assert.equal(f.calls.length, 5);
  config.dshOrigin = config.identityOrigin;
  await assert.rejects(api.readFavoriteStores(signal()), { code: "OWNER_UNAVAILABLE" });
  assert.equal(f.calls.length, 5);
});

test("native session verification has an interruptible lifetime even when its collaborator stalls", async () => {
  let resolve;
  const pending = new Promise(r => { resolve = r; });
  const api = createNativeFavoriteStores({
    configuration: () => ({ platform: "android", isDevice: false, development: true, identityOrigin: "http://10.0.2.2:18111", dshOrigin: "http://10.0.2.2:18112" }),
    readAdmission: () => pending,
    withRead: async () => assert.fail("no owner dispatch"),
  });
  const abort = new AbortController();
  const verification = api.verifyFavoriteSession(abort.signal, actorId);
  abort.abort();
  await assert.rejects(verification, { code: "OWNER_UNAVAILABLE" });
  resolve({ enabled: true, session: session() });
  await new Promise(done => setImmediate(done));
});

test("native adapter does not extend a shorter initial verified session lease", async t => {
  const f = await owners(t);
  const current = session();
  const initial = Date.parse(current.sessionExpiresAt);
  const api = createNativeFavoriteStores({
    configuration: () => ({ platform: "android", isDevice: false, development: true,
      identityOrigin: `http://10.0.2.2:${new URL(f.identityOrigin).port}`,
      dshOrigin: `http://10.0.2.2:${new URL(f.dshOrigin).port}` }),
    readAdmission: async () => ({ enabled: true, session: current }),
    withRead: async (_lifetime, read) => ({ kind: "ready", value: await read(token), expiresAt: initial + 10000 }),
  });
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (url, init) => {
    const parsed = new URL(url);
    return fetch(new URL(parsed.pathname + parsed.search, f.dshOrigin), init);
  });
  const result = await api.readFavoriteStores(signal(), actorId);
  assert.equal(result.expiresAt, initial);
  assert.deepEqual(result.value, { actorId, storeIds: [] });
  assert.equal(f.calls.length, 1);
});


test("favorite Web context round-trips Unicode and rejects noncanonical context before owner mutation", async t => {
  const { readFavoriteStores, writeFavoriteStore } = createFavoriteStoresTransport();
  const unicode = "عميل😀%";
  const f = await owners(t, unicode);
  const current = { ...session(), actorId: unicode };
  const encoded = encodeURIComponent(unicode);
  for (const invalid of ["%", "%FF", "%73ynthetic-customer", encoded.toLowerCase(), encoded + ",foreign"]) {
    const result = await PUT(request("?storeId=store-a&favorite=true", "PUT", { "X-Customer-Context": invalid }));
    assert.equal(result.status, 400);
  }
  assert.equal(f.calls.length, 0);
  assert.equal((await PUT(request("?storeId=store-a&favorite=true", "PUT", { "X-Customer-Context": "foreign" }))).status, 403);
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: { request: async (_name, _options, run) => run() } } });
  t.after(() => { if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator); else delete globalThis.navigator; });
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === "/api/customer-auth") return Response.json({ enabled: true, session: current, renewalRequired: false }, { headers: { "Cache-Control": "no-store" } });
    if (typeof url === "string" && url.startsWith(path)) {
      assert.equal(new Headers(init.headers).get("X-Customer-Context"), encoded);
      return (init.method === "PUT" ? PUT : GET)(request(url.slice(path.length), init.method, { ...init.headers, Cookie: customerCookieName(cookieOwner()) + "=" + token + "|" + encodeURIComponent(cookieOwner()) + "|" + encodeURIComponent(unicode) }));
    }
    return originalFetch(url, init);
  });
  assert.deepEqual((await readFavoriteStores(signal())).value, { actorId: unicode, storeIds: [] });
  assert.equal((await writeFavoriteStore(signal(), unicode, "store-a", true)).value.favorite, true);
  assert.equal(f.calls.length, 2);
});


test("favorite reads reverify Identity after DSH refusal and never fabricate Identity denial", async t => {
  const { readFavoriteStore, readFavoriteStores } = createFavoriteStoresTransport();
  const f = await owners(t);
  for (const status of [401, 403]) {
    f.refuse(status);
    const reads = f.identityReads();
    const reply = await GET(request());
    assert.equal(reply.status, 503);
    assert.deepEqual(await reply.json(), { error: "OWNER_UNAVAILABLE" });
    assert.equal(f.identityReads() - reads, 2);
  }
  const old = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: { request: async (_name, _options, run) => run() } } });
  t.after(() => { if (old) Object.defineProperty(globalThis, "navigator", old); else delete globalThis.navigator; });
  const originalFetch = globalThis.fetch;
  let current = session();
  let admissionReads = 0;
  let revokeAfter = false;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === "/api/customer-auth") {
      admissionReads++;
      return Response.json({ enabled: true, session: current, renewalRequired: false }, { headers: { "Cache-Control": "no-store" } });
    }
    if (typeof url === "string" && url.startsWith(path)) {
      const reply = await GET(request(url.slice(path.length), init.method, init.headers));
      if (revokeAfter) current = null;
      return reply;
    }
    return originalFetch(url, init);
  });
  await assert.rejects(readFavoriteStores(signal(), actorId), { status: 503, code: "OWNER_UNAVAILABLE" });
  assert.equal(admissionReads, 2);
  revokeAfter = true;
  await assert.rejects(readFavoriteStore(signal(), "store-a", actorId), { status: 401, code: "UNAUTHORIZED" });
  assert.equal(admissionReads, 4);
});

test("native favorite reads normalize DSH refusal after verified session readback", async t => {
  const f = await owners(t);
  const originalFetch = globalThis.fetch;
  const dshOrigin = "http://10.0.2.2:" + new URL(f.dshOrigin).port;
  let reads = 0;
  const api = createNativeFavoriteStores({
    configuration: () => ({ platform: "android", isDevice: false, development: true,
      identityOrigin: "http://10.0.2.2:" + new URL(f.identityOrigin).port, dshOrigin }),
    readAdmission: async () => ({ enabled: true, session: session() }),
    async withRead(lifetime, run) {
      reads++;
      try {
        const value = await run(token);
        return { kind: "ready", value, expiresAt: Date.parse(session().sessionExpiresAt) };
      } finally { lifetime.throwIfAborted(); reads++; }
    },
  });
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const target = new URL(url);
    assert.equal(target.origin, dshOrigin);
    return originalFetch(new URL(target.pathname + target.search, f.dshOrigin), init);
  });
  for (const status of [401, 403]) {
    f.refuse(status);
    await assert.rejects(api.readFavoriteStores(signal(), actorId), { status: 503, code: "OWNER_UNAVAILABLE" });
  }
  assert.equal(reads, 4);
});


test("favorite routes reject invalid configuration and distinguish detached or malformed Identity evidence", async t => {
  const f = await owners(t);
  for (const origin of [undefined, "http://127.0.0.1:99999", "http://127.0.0.1:18101"]) {
    if (origin === undefined) delete process.env.BTHWANI_ISOLATED_DSH_ORIGIN;
    else process.env.BTHWANI_ISOLATED_DSH_ORIGIN = origin;
    assert.equal((await GET(request())).status, 503);
  }
  process.env.BTHWANI_ISOLATED_DSH_ORIGIN = f.dshOrigin;
  assert.equal((await GET(request("", "GET", { Cookie: customerCookieName(cookieOwner()) + "=invalid" }))).status, 400);
  assert.equal((await PUT(request("?storeId=store-a&favorite=true", "PUT", { "Content-Length": "1" }))).status, 400);
  assert.equal((await GET(request("?storeId=INVALID"))).status, 400);
  assert.equal(f.calls.length, 0);
  f.changeAfterExchange({ ...session(), actorId: "different-customer" });
  assert.deepEqual(await (await GET(request())).json(), { error: "UNAUTHORIZED" });
  assert.equal(f.calls.length, 1);
  f.identityFailure(401, "UNRELATED");
  assert.deepEqual(await (await GET(request())).json(), { error: "OWNER_UNAVAILABLE" });
  f.identityFailure(401, "UNAUTHORIZED");
  assert.deepEqual(await (await GET(request())).json(), { error: "UNAUTHORIZED" });
  assert.equal(f.calls.length, 1);
});

test("native favorite admission rejects invalid selectors, unavailable Identity and unbound results", async () => {
  let config = { platform: "android", isDevice: false, development: true, identityOrigin: "http://10.0.2.2:18111", dshOrigin: "http://10.0.2.2:18112" };
  let state = { enabled: true, session: session() };
  let identityError;
  let outcome = { kind: "unavailable" };
  let ownerCalls = 0;
  const api = createNativeFavoriteStores({
    configuration: () => config,
    readAdmission: async () => {
      if (identityError) throw identityError;
      return state;
    },
    withRead: async () => { ownerCalls++; return outcome; },
  });
  for (const error of [new IdentityClientError(401, "UNAUTHORIZED"), new IdentityClientError(403, "FORBIDDEN")]) {
    identityError = error;
    await assert.rejects(api.verifyFavoriteSession(signal()), { code: "UNAUTHORIZED" });
  }
  for (const error of [new IdentityClientError(401, "OTHER"), new Error("unavailable")]) {
    identityError = error;
    await assert.rejects(api.verifyFavoriteSession(signal()), { code: "OWNER_UNAVAILABLE" });
  }
  identityError = undefined;
  state = { enabled: false, session: null };
  await assert.rejects(api.verifyFavoriteSession(signal()), { code: "OWNER_UNAVAILABLE" });
  for (const bad of [null, { ...session(), role: "merchant" }, { ...session(), sessionExpiresAt: new Date(0).toISOString() }]) {
    state = { enabled: true, session: bad };
    await assert.rejects(api.verifyFavoriteSession(signal()), { code: "UNAUTHORIZED" });
  }
  state = { enabled: true, session: session() };
  assert.equal((await api.verifyFavoriteSession(signal(), actorId)).actorId, actorId);
  await assert.rejects(api.readFavoriteStores(signal(), actorId, "UPPER"), { code: "INVALID_REQUEST" });
  await assert.rejects(api.readFavoriteStore(signal(), "UPPER"), { code: "INVALID_REQUEST" });
  for (const [actor, id, value] of [[actorId, "UPPER", true], [actorId, "store-a", 1], ["", "store-a", true], [1, "store-a", true]]) {
    await assert.rejects(api.writeFavoriteStore(signal(), actor, id, value), { code: "INVALID_REQUEST" });
  }
  const valid = config;
  for (const bad of [{ platform: "ios" }, { identityOrigin: undefined }, { dshOrigin: undefined },
    { identityOrigin: "https://10.0.2.2:18111" }, { dshOrigin: "https://10.0.2.2:18112" }, { dshOrigin: "http://10.0.2.2:99999" }]) {
    config = { ...valid, ...bad };
    await assert.rejects(api.readFavoriteStores(signal()), { code: "OWNER_UNAVAILABLE" });
  }
  assert.equal(ownerCalls, 0);
  config = valid;
  await assert.rejects(api.readFavoriteStores(signal()), { code: "OWNER_UNAVAILABLE" });
  outcome = { kind: "signed-out" };
  await assert.rejects(api.readFavoriteStores(signal()), { code: "UNAUTHORIZED" });
  outcome = { kind: "ready", value: { actorId, storeIds: [] }, expiresAt: 0 };
  await assert.rejects(api.readFavoriteStores(signal()), { code: "UNAUTHORIZED" });
  outcome = { kind: "ready", value: { actorId: "foreign", storeIds: [] }, expiresAt: Date.now() + 5000 };
  await assert.rejects(api.readFavoriteStores(signal()), { code: "OWNER_UNAVAILABLE" });
  assert.equal(ownerCalls, 4);
});

test("Web favorite rejects untrusted owner representation and revalidates failed reads and uncertain writes", async t => {
  const { readFavoriteStore, readFavoriteStores, verifyFavoriteSession, writeFavoriteStore } = createFavoriteStoresTransport();
  const old = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: { request: async (_name, _options, run) => run() } } });
  t.after(() => { if (old) Object.defineProperty(globalThis, "navigator", old); else delete globalThis.navigator; });
  let identity = { enabled: true, session: session(), renewalRequired: false };
  let reply;
  let calls = 0, reads = 0;
  t.mock.method(globalThis, "fetch", async url => {
    if (url === "/api/customer-auth") {
      reads++;
      return Response.json(identity, { headers: { "Cache-Control": "no-store" } });
    }
    calls++;
    if (reply instanceof Error) throw reply;
    return reply;
  });
  assert.equal((await verifyFavoriteSession(signal(), actorId)).actorId, actorId);
  await assert.rejects(readFavoriteStores(signal(), actorId, "UPPER"), { code: "INVALID_REQUEST" });
  await assert.rejects(readFavoriteStore(signal(), "UPPER"), { code: "INVALID_REQUEST" });
  for (const [actor, id, value] of [[actorId, "UPPER", true], [actorId, "store-a", 1], ["", "store-a", true], [1, "store-a", true]]) {
    await assert.rejects(writeFavoriteStore(signal(), actor, id, value), { code: "INVALID_REQUEST" });
  }
  assert.equal(calls, 0);
  reply = Response.json({ actorId, storeIds: ["store-b"] }, { headers: { "Cache-Control": "no-store" } });
  assert.deepEqual((await readFavoriteStores(signal(), actorId, "store-a")).value.storeIds, ["store-b"]);
  for (const value of [new Error("network"), Response.json({ actorId, storeIds: [] }),
    Response.json({ actorId: "foreign", storeIds: [] }, { headers: { "Cache-Control": "no-store" } }),
    Response.json({ error: "UNAUTHORIZED" }, { status: 401, headers: { "Cache-Control": "no-store" } })]) {
    reply = value;
    const before = reads;
    await assert.rejects(readFavoriteStores(signal(), actorId), { code: "OWNER_UNAVAILABLE" });
    assert.equal(reads - before, 2);
  }
  reply = new Error("lost write");
  await assert.rejects(writeFavoriteStore(signal(), actorId, "store-a", true), { code: "OPERATION_RESULT_UNKNOWN" });
  identity = { enabled: false, session: null, renewalRequired: false };
  await assert.rejects(verifyFavoriteSession(signal()), { code: "OWNER_UNAVAILABLE" });
  assert.equal(calls, 6);
});

test("direct favorites bind one foreground family and never relay or mutate a replacement session", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://customer.bthwani.localhost:8081" } });
  t.after(() => previous ? Object.defineProperty(globalThis, "location", previous) : Reflect.deleteProperty(globalThis, "location"));
  const idOrigin = "http://identity.bthwani.localhost:3211";
  const dshOrigin = "http://dsh.bthwani.localhost:3212";
  const familyId = "12345678-1234-4234-8234-123456789abc";
  const replacement = "12345678-1234-4234-8234-123456789abd";
  const grant = Buffer.alloc(68, 7).toString("base64url");
  const principal = session();
  let family = familyId, favorite = false, loseFamily = false, writes = 0;
  const json = value => Response.json(value, { headers: { "Cache-Control": "no-store" } });
  const operations = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === idOrigin + "/v1/browser/sessions/current") {
      assert.equal(init.credentials, "include");
      return json({ enabled: true, renewalRequired: false, session: principal, familyId: family });
    }
    if (url === idOrigin + "/v1/browser/sessions/owner-grant") {
      assert.equal(init.headers["X-Session-Context"], "customer:" + actorId + ":" + family);
      operations.push(init.headers["X-Bthwani-Owner-Operation"]);
      return json({ grant, expiresAt: new Date(Date.now() + 15000).toISOString() });
    }
    assert.ok(url.startsWith(dshOrigin + ownerPath));
    assert.equal(init.credentials, "omit");
    assert.equal(init.headers.Authorization, "Bearer " + grant);
    if (init.method === "PUT") {
      favorite = JSON.parse(init.body).favorite;
      writes++;
      if (loseFamily) family = replacement;
    }
    return json(url === dshOrigin + ownerPath
      ? { actorId, storeIds: favorite ? ["store-a"] : [] }
      : { actorId, storeId: "store-a", favorite });
  });
  const api = createFavoriteStoresTransport();
  await assert.rejects(api.writeFavoriteStore(signal(), actorId, "store-a", true), { code: "UNAUTHORIZED" });
  assert.equal(writes, 0);
  assert.deepEqual((await api.readFavoriteStores(signal())).value, { actorId, storeIds: [] });
  assert.equal((await api.readFavoriteStore(signal(), "store-a", actorId)).value.favorite, false);
  assert.equal((await api.writeFavoriteStore(signal(), actorId, "store-a", true)).value.favorite, true);
  loseFamily = true;
  await assert.rejects(api.writeFavoriteStore(signal(), actorId, "store-a", false), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(writes, 2);
  await assert.rejects(api.verifyFavoriteSession(signal(), actorId), { code: "UNAUTHORIZED" });
  await assert.rejects(api.readFavoriteStores(signal()), { code: "UNAUTHORIZED" });
  await assert.rejects(api.writeFavoriteStore(signal(), actorId, "store-a", true), { code: "UNAUTHORIZED" });
  assert.equal(writes, 2);
  assert.deepEqual(operations, ["listCurrentCustomerFavoriteStores", "getCurrentCustomerFavoriteStore", "setCurrentCustomerFavoriteStore", "setCurrentCustomerFavoriteStore"]);
  const nextVisit = createFavoriteStoresTransport();
  assert.equal((await nextVisit.readFavoriteStore(signal(), "store-a")).value.favorite, false);
});
