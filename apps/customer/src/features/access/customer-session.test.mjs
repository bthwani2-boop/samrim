import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { isIdentityActorId, isIdentityCredential, isolatedIdentityStorageOrigin, identityOperations as ops } from "@bthwani/identity";
import { DELETE, GET, POST } from "../../../app/api/customer-auth+api.ts";
import { createCustomerNativeSession } from "./customer-native-session.ts";
import { customerCookieName, customerRefreshCookieName, readCustomerCookies } from "./customer-session-cookie.ts";
import { customerWebConfig, readCustomerContext, trustedCustomerRequest } from "./customer-web-boundary.ts";

const cookieOwner = () => process.env.BTHWANI_ISOLATED_IDENTITY_ORIGIN ?? "http://127.0.0.1:18102";
const browser = "http://localhost:18101";
const token = n => Buffer.alloc(32, n).toString("base64url");
const access = token(1);
const refresh = token(2);
const nextAccess = token(3);
const nextRefresh = token(4);
const ticket = "f".repeat(48);
const actor = "fixture-customer-a";
const expiry = seconds => new Date(Date.now() + seconds * 1000).toISOString();
const session = (seconds = 600, actorId = actor, role = "customer") => ({ actorId, role, sessionExpiresAt: expiry(seconds) });
const cookiePair = (a = access, r = refresh) => customerCookieName(cookieOwner()) + "=" + a + "; " + customerRefreshCookieName(cookieOwner()) + "=" + r;
const signal = () => new AbortController().signal;

function request(method = "GET", data, cookie, overrides = {}, url = browser + "/api/customer-auth") {
  return new Request(url, { method, headers: {
    Host: new URL(browser).host, "Sec-Fetch-Site": "same-origin",
    ...(method === "GET" ? {} : { Origin: browser }),
    ...(data === undefined ? {} : { "Content-Type": "application/json" }),
    ...(cookie === undefined ? {} : { Cookie: cookie }), ...overrides,
  }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
}

async function fixture(t) {
  const calls = [];
  let live = access;
  let family = refresh;
  let verified = session();
  let outage = false;
  let rotatedActor = actor;
  let revokeFailure = false;
  let enrollFailure = false;
  let issuedRole = "customer";
  let familyActor = actor, familyRole = "customer";
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const key = req.headers.authorization?.slice(7);
    calls.push({ path: req.url, method: req.method, key });
    const json = (status, value) => {
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(value));
    };
    const empty = () => { res.writeHead(204, { "Cache-Control": "no-store" }); res.end(); };
    const denied = () => { res.setHeader("WWW-Authenticate", 'Bearer realm="identity"'); return json(401, { error: "UNAUTHORIZED" }); };
    if (outage) return json(503, { error: "OWNER_UNAVAILABLE" });
    switch (req.url) {
      case ops.issueCustomerPhoneChallenge.path:
        return json(201, { ticket });
      case ops.verifyCustomerPhoneChallenge.path:
        live = access; verified = session(600, actor, issuedRole);
        return json(200, { accessToken: live, sessionExpiresAt: verified.sessionExpiresAt });
      case ops.establishPersistentIdentitySession.path:
        if (enrollFailure) return json(503, { error: "OWNER_UNAVAILABLE" });
        if (key !== live) return denied();
        family = refresh; familyActor = verified.actorId; familyRole = verified.role;
        return json(201, { refreshToken: family, refreshExpiresAt: expiry(3600) });
      case ops.getVerifiedIdentitySession.path:
        if (req.method === "GET") return key === live ? json(200, verified) : denied();
        if (key !== live) return denied();
        live = null; return empty();
      case ops.rotatePersistentIdentitySession.path: {
        if (key !== family) return denied();
        const expected = req.headers["x-session-context"];
        if (expected !== undefined && expected !== familyRole + ":" + encodeURIComponent(familyActor)) {
          return json(409, { error: "SESSION_CONTEXT_CHANGED" });
        }
        if (req.method === "DELETE") {
          if (revokeFailure) return json(503, { error: "OWNER_UNAVAILABLE" });
          family = null; live = null; return empty();
        }
        live = nextAccess; family = nextRefresh; verified = session(600, rotatedActor);
        familyActor = rotatedActor; familyRole = verified.role;
        return json(200, { accessToken: live, refreshToken: family,
          sessionExpiresAt: verified.sessionExpiresAt, refreshExpiresAt: expiry(3600) });
      }
      default: return json(404, { error: "NOT_FOUND" });
    }
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const origin = "http://127.0.0.1:" + server.address().port;
  const config = { BTHWANI_ISOLATED_TEST_MODE: "true", BTHWANI_ISOLATED_CUSTOMER_WEB_ORIGIN: browser,
    BTHWANI_ISOLATED_IDENTITY_ORIGIN: origin, EXPO_PUBLIC_BTHWANI_ISOLATED_IDENTITY_ORIGIN: origin };
  const old = Object.fromEntries(Object.keys(config).map(name => [name, process.env[name]]));
  Object.assign(process.env, config);
  t.after(() => {
    for (const [name, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });
  return { origin, calls, short: () => { verified = session(60); },
    outage: value => { outage = value; }, actor: value => { rotatedActor = value; },
    wrongRole: () => { verified = session(600, actor, "merchant"); },
    foreignFamily: (id, role = "customer") => { familyActor = id; familyRole = role; },
    revokeFailure: value => { revokeFailure = value; }, enrollFailure: value => { enrollFailure = value; },
    issuedRole: value => { issuedRole = value; }, retire: () => { live = null; family = null; },
    current: () => live, family: () => family };
}

test("cookie admission rejects ambiguity and noncanonical credentials", () => {
  assert.deepEqual(readCustomerCookies(request(), cookieOwner()), { access: null, refresh: null, actorId: null });
  assert.deepEqual(readCustomerCookies(request("GET", undefined, cookiePair()), cookieOwner()), { access, refresh, actorId: null });
  for (const value of [customerCookieName(cookieOwner()), customerCookieName(cookieOwner()) + "=invalid", customerCookieName(cookieOwner()) + "=" + token(1).slice(0, -1) + "B",
    cookiePair() + "; " + customerCookieName(cookieOwner()) + "=" + access, cookiePair() + "; " + customerRefreshCookieName(cookieOwner()) + "=" + refresh,
    customerCookieName(cookieOwner()) + "=" + access + "," + refresh, "other=" + "x".repeat(8193)]) {
    assert.equal(readCustomerCookies(request("GET", undefined, value), cookieOwner()), null);
  }
});

test("disabled or foreign browser boundaries cannot call Identity", async t => {
  const owner = await fixture(t);
  process.env.BTHWANI_ISOLATED_TEST_MODE = "false";
  assert.deepEqual(await (await GET(request())).json(), { enabled: false, session: null, renewalRequired: false });
  assert.equal((await POST(request("POST", { phone: "+967770000001" }))).status, 503);
  process.env.BTHWANI_ISOLATED_TEST_MODE = "true";
  for (const overrides of [{ Host: "foreign.invalid" }, { "Sec-Fetch-Site": "same-site" },
    { Origin: "http://localhost:18102" }, { Authorization: "Bearer caller" }, { "X-Actor-Id": "other" },
    { "X-Forwarded-Host": "other.invalid" }, { "X-Forwarded-Proto": "https" }]) {
    assert.equal((await GET(request("GET", undefined, cookiePair(), overrides))).status, 403);
    assert.equal((await POST(request("POST", { refresh: true }, cookiePair(), overrides))).status, 403);
  }
  assert.equal((await GET(request("GET", undefined, cookiePair(), {}, browser + "/api/customer-auth?x=1"))).status, 403);
  assert.equal((await GET(request("GET", undefined, cookiePair() + "; " + customerCookieName(cookieOwner()) + "=" + access))).status, 400);
  assert.equal((await DELETE(request("DELETE", { unexpected: true }, cookiePair()))).status, 400);
  assert.equal(owner.calls.length, 0);
});

test("Web authenticates via original SDK, GET is observation, renewal and logout are explicit", async t => {
  const owner = await fixture(t);
  const removed = await POST(request("POST", { phone: "+967770000001" }));
  assert.equal(removed.status, 400);
  assert.equal(owner.calls.length, 0);
  const login = await POST(request("POST", { ticket, code: "123456" }));
  assert.equal(login.status, 200);
  assert.equal(login.headers.get("Cache-Control"), "no-store");
  const cookies = login.headers.getSetCookie();
  assert.equal(cookies.length, 2);
  assert.ok(cookies.every(value => value.includes("HttpOnly; SameSite=Strict") && !value.includes("Domain=")));
  const body = await login.json();
  assert.equal(body.session.actorId, actor);
  assert.ok(!JSON.stringify(body).includes(access) && !JSON.stringify(body).includes(refresh));
  assert.equal((await POST(request("POST", { ticket, code: "123456" }, cookiePair()))).status, 409);
  owner.short();
  const observed = await GET(request("GET", undefined, cookiePair()));
  assert.equal((await observed.json()).renewalRequired, true);
  assert.equal(observed.headers.getSetCookie().length, 0);
  assert.ok(!owner.calls.some(call => call.path === ops.rotatePersistentIdentitySession.path));
  const renewed = await POST(request("POST", { refresh: true }, cookiePair()));
  assert.equal(renewed.status, 200);
  assert.equal((await renewed.json()).session.actorId, actor);
  assert.ok(renewed.headers.getSetCookie()[0].includes(nextAccess));
  const logoutRequest = request("DELETE", undefined, cookiePair(nextAccess, nextRefresh), { "X-Customer-Context": actor });
  const logout = await DELETE(new Request(logoutRequest, {
    // Expo's Node adapter exposes a stream even when DELETE has no body.
    body: new ReadableStream({ start(controller) { controller.close(); } }),
    duplex: "half",
  }));
  assert.equal(logout.status, 204);
  assert.ok(logout.headers.getSetCookie().every(value => value.endsWith("Max-Age=0")));
  assert.equal(owner.current(), null);
  assert.equal(owner.family(), null);
});

test("Web fails closed on wrong role, mixed actor renewal, owner outage and unconfirmed logout", async t => {
  const owner = await fixture(t);
  owner.outage(true);
  assert.equal((await GET(request("GET", undefined, cookiePair()))).status, 503);
  assert.equal((await DELETE(request("DELETE", undefined, cookiePair(), { "X-Customer-Context": actor }))).headers.getSetCookie().length, 0);
  owner.outage(false);
  owner.revokeFailure(true);
  const deniedLogout = await DELETE(request("DELETE", undefined, cookiePair(), { "X-Customer-Context": actor }));
  assert.equal(deniedLogout.status, 503);
  assert.equal(deniedLogout.headers.getSetCookie().length, 0);
  owner.revokeFailure(false);
  owner.short(); owner.actor("fixture-other");
  const rejected = await POST(request("POST", { refresh: true }, cookiePair()));
  assert.equal(rejected.status, 403);
  assert.equal(owner.family(), null);
  assert.equal(owner.current(), null);
});

test("Web wrong-role proof and failed enrollment never issue browser credentials", async t => {
  const owner = await fixture(t);
  owner.wrongRole();
  assert.equal((await GET(request("GET", undefined, cookiePair()))).status, 403);
  owner.enrollFailure(true);
  const result = await POST(request("POST", { ticket, code: "123456" }));
  assert.equal(result.status, 503);
  assert.equal(result.headers.getSetCookie().length, 0);
  assert.equal(owner.current(), null);
});

const accessKey = "bthwani.customer.synthetic-identity.v1";
const refreshKey = accessKey + ".refresh.v1";
const pendingKey = accessKey + ".pending.v1";
const bindingKey = accessKey + ".binding.v1";
function storage(initial = {}) {
  const values = new Map(Object.entries(initial));
  let failWrite = null;
  const store = { get: async key => values.get(key) ?? null,
    put: async (key, value) => { if (key === failWrite) throw new Error("synthetic storage failure"); values.set(key, value); },
    remove: async key => { values.delete(key); } };
  return { store, values, fail: key => { failWrite = key; } };
}
test("native installed-session read rejects cancellation and expiration during final storage observation", async t => {
  for (const operation of ["read", "owner-read"]) {
    for (const invalidation of ["cancelled", "expired"]) {
      await t.test(operation + " " + invalidation, async st => {
        const f = await fixture(st);
        const local = storage({ [accessKey]: access, [refreshKey]: refresh,
          [bindingKey]: JSON.stringify({ origin: f.origin, actorId: actor }) });
        const original = [...local.values];
        const clock = Date.now();
        let observedNow = clock;
        st.mock.method(Date, "now", () => observedNow);
        const controller = new AbortController();
        const get = local.store.get;
        local.store.get = async key => {
          const value = await get(key);
          if (key === bindingKey && f.calls.length === 1) {
            if (invalidation === "cancelled") controller.abort();
            else observedNow = clock + 601_000;
          }
          return value;
        };
        const native = createCustomerNativeSession(local.store, f.origin);
        let dispatched = false;
        const result = operation === "read" ? native.read(controller.signal)
          : native.withRead(controller.signal, async () => { dispatched = true; return { actorId: actor }; }, actor);
        await assert.rejects(result, invalidation === "cancelled" ? { name: "AbortError" } : /OWNER_RESPONSE_STALE/);
        assert.equal(dispatched, false);
        assert.deepEqual(f.calls.map(({ path, method }) => ({ path, method })), [
          { path: ops.getVerifiedIdentitySession.path, method: "GET" },
        ]);
        assert.deepEqual([...local.values], original);
      });
    }
  }
});

test("native unbound prior credentials remain untouched and never reach a different origin", async t => {
  const owner = await fixture(t);
  const old = storage({ [accessKey]: access, [refreshKey]: refresh });
  const native = createCustomerNativeSession(old.store, owner.origin);
  await assert.rejects(native.read(signal()), /OWNER_UNAVAILABLE/);
  await assert.rejects(native.signOut(signal(), actor), /OWNER_UNAVAILABLE/);
  assert.equal(old.values.get(accessKey), access);
  assert.equal(old.values.get(refreshKey), refresh);
  assert.equal(owner.calls.length, 0);
  for (const raw of ["https://example.invalid:1234", "http://127.0.0.1", "http://127.0.0.1:8080/", "http://u@localhost:8080"]) {
    assert.equal(isolatedIdentityStorageOrigin(raw), null);
    const rejected = createCustomerNativeSession(storage().store, raw);
    assert.deepEqual(await rejected.read(signal()), { enabled: false, session: null });
    await assert.rejects(rejected.requestCode("+967770000001", signal()), /OWNER_UNAVAILABLE/);
  }
});

test("native persistent enrollment, cold read, rotation, stale owner result and durable logout", async t => {
  const owner = await fixture(t);
  const local = storage();
  const native = createCustomerNativeSession(local.store, owner.origin);
  assert.equal(await native.requestCode("+967770000001", signal()), ticket);
  assert.equal((await native.verify(ticket, "123456", signal())).actorId, actor);
  assert.equal(local.values.get(accessKey), access);
  assert.equal(local.values.get(refreshKey), refresh);
  assert.equal(local.values.has(pendingKey), false);
  assert.equal(JSON.parse(local.values.get(bindingKey)).actorId, actor);
  const cold = createCustomerNativeSession(local.store, owner.origin);
  assert.equal((await cold.read(signal())).session.actorId, actor);
  owner.short();
  assert.equal((await cold.read(signal())).session.actorId, actor);
  assert.equal(local.values.get(accessKey), nextAccess);
  assert.equal(local.values.get(refreshKey), nextRefresh);
  assert.deepEqual(await cold.withRead(signal(), async () => ({ actorId: "fixture-other" })), { kind: "unavailable" });
  let resolve;
  let entered;
  const started = new Promise(done => { entered = done; });
  const late = cold.withRead(signal(), () => { entered(); return new Promise(done => { resolve = done; }); }, actor);
  await started;
  await cold.signOut(signal(), actor);
  resolve({ actorId: actor });
  assert.deepEqual(await late, { kind: "signed-out" });
  assert.equal(local.values.size, 0);
  assert.equal(owner.family(), null);
});

test("native storage write failure and unconfirmed logout cannot admit a session", async t => {
  const owner = await fixture(t);
  const local = storage();
  const native = createCustomerNativeSession(local.store, owner.origin);
  local.fail(refreshKey);
  await assert.rejects(native.verify(ticket, "123456", signal()), /storage failure/);
  assert.equal(owner.family(), null);
  assert.equal(local.values.size, 0);
  local.fail(null);
  await native.verify(ticket, "123456", signal());
  owner.revokeFailure(true);
  await assert.rejects(native.signOut(signal(), actor));
  assert.equal(local.values.get(pendingKey), "sign-out");
  await assert.rejects(createCustomerNativeSession(local.store, owner.origin).read(signal()));
  owner.revokeFailure(false);
  assert.equal((await native.read(signal())).session, null);
  assert.equal(local.values.size, 0);
});

test("Customer native refuses a foreign live short-lived bearer before rotation or recovery", async t => {
  const owner = await fixture(t);
  owner.short();
  const local = storage({ [accessKey]: access, [refreshKey]: refresh,
    [bindingKey]: JSON.stringify({ origin: owner.origin, actorId: "fixture-other" }) });
  const native = createCustomerNativeSession(local.store, owner.origin);
  await assert.rejects(native.read(signal()), { code: "OWNER_RESPONSE_STALE" });
  assert.equal(owner.calls.filter(c => c.method !== "GET").length, 0);
  assert.equal(owner.current(), access);
  assert.equal(owner.family(), refresh);
  assert.equal(local.values.size, 3);
  local.values.set(pendingKey, "sign-out");
  await assert.rejects(native.read(signal()), { code: "OWNER_RESPONSE_STALE" });
  assert.equal(owner.calls.filter(c => c.method !== "GET").length, 0);
  assert.equal(owner.current(), access);
  assert.equal(owner.family(), refresh);
  assert.equal(local.values.size, 4);
});

test("native rotation to a different actor is rejected and quarantined", async t => {
  const owner = await fixture(t);
  const local = storage();
  const native = createCustomerNativeSession(local.store, owner.origin);
  await native.verify(ticket, "123456", signal());
  owner.short(); owner.actor("fixture-other");
  await assert.rejects(native.read(signal()));
  assert.equal(owner.family(), null);
  assert.equal(local.values.get(pendingKey), "refreshing");
  assert.equal((await native.read(signal())).session, null);
});

test("Customer DSH context admits exactly canonical UTF-8 actor IDs", () => {
  const read = value => readCustomerContext(request("GET", undefined, undefined, {"X-Customer-Context":value}));
  for (const actorId of ["a".repeat(128), "\u0634".repeat(64), "\u{1f600}".repeat(32), "\ufeff", "a%b", "a\u00a0b"]) {
    assert.equal(read(encodeURIComponent(actorId)), actorId);
  }
  for (const actorId of ["a".repeat(129), "\u0634".repeat(65), "\u{1f600}".repeat(33), "a\u0000b", "\u0085a", "a ", "\u00a0a"]) {
    assert.equal(read(encodeURIComponent(actorId)), null);
  }
  for (const encoded of ["", "%", "%FF", "%ED%A0%80", "%61"]) assert.equal(read(encoded), null);
});

test("Customer context request boundary accepts only the configured origin and permitted query", async t => {
  const f = await fixture(t);
  const target = { browser, owner: f.origin };
  assert.deepEqual(customerWebConfig(), target);
  const path = "/api/customer-auth";
  const url = browser + path;
  const check = (input, allowQuery = false) => trustedCustomerRequest(input, target, "GET", path, allowQuery);
  assert.equal(check(request("GET", undefined, undefined, { Origin: browser, "X-Forwarded-Host": new URL(browser).host, "X-Forwarded-Proto": "http" })), true);
  assert.equal(check(request("GET", undefined, undefined, {}, url + "?page=2")), false);
  assert.equal(check(request("GET", undefined, undefined, {}, url + "?page=2"), true), true);
  assert.equal(check(request("GET", undefined, undefined, {}, url + "#fragment")), false);
  assert.equal(check(request("GET", undefined, undefined, {}, browser + "/wrong")), false);
  assert.equal(check(request("POST")), false);
  for (const headers of [{ Origin: "http://localhost:18103" }, { "X-Forwarded-Host": "foreign.invalid" }, { "X-Forwarded-Proto": "https" }, { "X-Role": "customer" }, { "X-Operator-Role": "operator" }]) {
    assert.equal(check(request("GET", undefined, undefined, headers)), false);
  }
  for (const origin of ["", "not a URL", "https://127.0.0.1:18101", "http://external.invalid:18101", "http://127.0.0.1", browser + "/path", f.origin, "http://localhost:" + new URL(f.origin).port, "http://localhost:0"]) {
    process.env.BTHWANI_ISOLATED_CUSTOMER_WEB_ORIGIN = origin;
    assert.equal(customerWebConfig(), null);
  }
  assert.equal(f.calls.length, 0);
});

test("native rejects malformed stored bindings and unknown recovery markers without dispatch or deletion", async t => {
  const f = await fixture(t);
  const base = { [accessKey]: access, [refreshKey]: refresh, [bindingKey]: JSON.stringify({ origin: f.origin, actorId: actor }) };
  for (const change of [
    { [bindingKey]: JSON.stringify({origin:f.origin, actorId:"\u0634".repeat(65)}) },
    { [bindingKey]: JSON.stringify({origin:f.origin, actorId:"a\u0000b"}) },
    { [accessKey]: "" }, { [accessKey]: access.slice(0,-1)+"B" },
    { [pendingKey]: "unknown-marker" },
  ]) {
    const local = storage({ ...base, ...change });
    const before = [...local.values];
    const native = createCustomerNativeSession(local.store, f.origin);
    await assert.rejects(native.read(signal()), /OWNER_UNAVAILABLE|SIGN_OUT_REQUIRED/);
    await assert.rejects(native.signOut(signal(), actor), /OWNER_UNAVAILABLE|SIGN_OUT_REQUIRED/);
    assert.deepEqual([...local.values], before);
    assert.equal(f.calls.length, 0);
  }
});

test("native requires acknowledged quarantine before a credential command", async t => {
  const f = await fixture(t);
  const local = storage();
  const put = local.store.put;
  local.store.put = async (key, value) => { if (key !== pendingKey) await put(key, value); };
  await assert.rejects(createCustomerNativeSession(local.store, f.origin).verify(ticket, "123456", signal()));
  assert.equal(f.calls.length, 0);
  assert.equal(local.values.size, 0);
});

test("native rejects a received session until its exact storage handoff is acknowledged", async t => {
  const f = await fixture(t);
  const local = storage();
  const remove = local.store.remove;
  local.store.remove = async key => { if (key !== pendingKey) await remove(key); };
  await assert.rejects(createCustomerNativeSession(local.store, f.origin).verify(ticket, "123456", signal()));
  assert.equal(f.family(), null);
  assert.equal(f.current(), null);
  assert.equal(local.values.get(pendingKey), "issuing");
});

test("native rejects malformed expected context before Identity or DSH reads", async t => {
  const f = await fixture(t);
  const local = storage({ [accessKey]: access, [refreshKey]: refresh, [bindingKey]: JSON.stringify({origin:f.origin, actorId:actor}) });
  const native = createCustomerNativeSession(local.store, f.origin);
  for (const invalid of ["", "a\u0000b", "\u0634".repeat(65), "a ", "\ud800"]) {
    assert.deepEqual(await native.withRead(signal(), () => assert.fail("unexpected dispatch"), invalid), {kind:"unavailable"});
  }
  assert.equal(f.calls.length, 0);
});

test("native cannot confirm logout when a credential removal is unacknowledged", async t => {
  const f = await fixture(t);
  const local = storage({ [accessKey]: access, [refreshKey]: refresh, [bindingKey]: JSON.stringify({origin:f.origin, actorId:actor}) });
  const remove = local.store.remove;
  local.store.remove = async key => { if (key !== refreshKey) await remove(key); };
  const native = createCustomerNativeSession(local.store, f.origin);
  await assert.rejects(native.signOut(signal(), actor));
  assert.equal(f.family(), null);
  assert.equal(local.values.get(refreshKey), refresh);
  assert.equal(local.values.get(pendingKey), "sign-out");
  assert.equal(JSON.parse(local.values.get(bindingKey)).actorId, actor);
  local.store.remove = remove;
  assert.equal((await native.read(signal())).session, null);
  assert.equal(local.values.size, 0);
});

test("Identity public predicates admit exactly owner opaque credentials and UTF-8 actors", () => {
  assert.equal(isIdentityCredential(access), true);
  for (const value of [null, 123, "", access + "\n", access.slice(0,-1) + "B", access.slice(1)]) assert.equal(isIdentityCredential(value), false);
  for (const value of ["\ufeff", "\u0634".repeat(64), "a%b"]) assert.equal(isIdentityActorId(value), true);
  for (const value of [null, "", "\u0634".repeat(65), "\u0085a", "\ud800", "a "]) assert.equal(isIdentityActorId(value), false);
});

test("native disabled, incomplete and foreign storage snapshots never dispatch", async t => {
  const f = await fixture(t);
  for (const origin of [undefined, "not a URL", "ftp://127.0.0.1:18101", "http://127.0.0.1"]) assert.equal(isolatedIdentityStorageOrigin(origin), null);
  assert.equal(isolatedIdentityStorageOrigin("https://10.0.2.2:18101"), "https://10.0.2.2:18101");
  const disabled = createCustomerNativeSession(storage().store, null);
  assert.deepEqual(await disabled.read(signal()), {enabled:false,session:null});
  assert.deepEqual(await disabled.withRead(signal(), () => assert.fail("disabled")), {kind:"unavailable"});
  await assert.rejects(disabled.requestCode("+967770000001", signal()), /OWNER_UNAVAILABLE/);
  await assert.rejects(disabled.signOut(signal(), actor), /OWNER_UNAVAILABLE/);
  const binding = JSON.stringify({origin:f.origin,actorId:actor});
  for (const raw of ["{", "null", "{}", JSON.stringify({origin:123,actorId:actor}), JSON.stringify({origin:browser,actorId:actor})]) {
    const local = storage({[bindingKey]:raw});
    await assert.rejects(createCustomerNativeSession(local.store, f.origin).read(signal()), /OWNER_UNAVAILABLE/);
    assert.equal(local.values.get(bindingKey), raw);
  }
  for (const initial of [{[accessKey]:access,[bindingKey]:binding}, {[refreshKey]:refresh,[bindingKey]:binding}]) {
    await assert.rejects(createCustomerNativeSession(storage(initial).store, f.origin).read(signal()), /SIGN_OUT_REQUIRED/);
  }
  const active = createCustomerNativeSession(storage({[accessKey]:access,[refreshKey]:refresh,[bindingKey]:binding}).store,f.origin);
  await assert.rejects(active.requestCode("+967770000001",signal()), /SIGN_OUT_REQUIRED/);
  await assert.rejects(active.verify(ticket,"123456",signal()), /SIGN_OUT_REQUIRED/);
  assert.equal(f.calls.length,0);
});

test("native verified read returns an exact current result and withholds it after rotation", async t => {
  const f = await fixture(t);
  const local = storage();
  const native = createCustomerNativeSession(local.store,f.origin);
  assert.deepEqual(await native.withRead(signal(), () => assert.fail("signed out")), {kind:"signed-out"});
  await native.verify(ticket,"123456",signal());
  assert.deepEqual(await native.withRead(signal(), () => assert.fail("foreign actor"),"foreign"), {kind:"signed-out"});
  const result = await native.withRead(signal(), async (bearer, verifiedActor) => {assert.equal(bearer,access);assert.equal(verifiedActor,actor);return {actorId:actor};},actor);
  assert.equal((await native.withRead(signal(), async (bearer, verifiedActor) => {assert.equal(bearer,access);assert.equal(verifiedActor,actor);return {actorId:actor};})).kind,"ready");
  assert.equal(result.kind,"ready");
  assert.deepEqual(result.value,{actorId:actor});
  assert.ok(result.expiresAt > Date.now());
  const rotated = await native.withRead(signal(), async () => {f.short();return {actorId:actor};},actor);
  assert.deepEqual(rotated,{kind:"unavailable"});
  assert.equal(local.values.get(accessKey),nextAccess);
  f.retire();
  assert.equal((await native.read(signal())).session,null);
  assert.equal(local.values.size,0);
  await native.signOut(signal(), actor);
});

test("native refresh must acknowledge its marker before any rotation and preserve the exact family", async t => {
  const f = await fixture(t);
  const local = storage();
  const native = createCustomerNativeSession(local.store,f.origin);
  await native.verify(ticket,"123456",signal());
  const put = local.store.put;
  local.store.put = async (key,value) => {if(key !== pendingKey) await put(key,value);};
  f.short();
  await assert.rejects(native.read(signal()), /OPERATION_RESULT_UNKNOWN/);
  assert.equal(f.calls.filter(c => c.path === ops.rotatePersistentIdentitySession.path && c.method === "POST").length,0);
  assert.equal(local.values.get(refreshKey),refresh);
  assert.equal(f.family(),refresh);
});

test("native handoff with a lost credential write rejects the receipt and compensates", async t => {
  const f = await fixture(t);
  const local = storage();
  const put = local.store.put;
  local.store.put = async (key,value) => {if(key !== refreshKey) await put(key,value);};
  await assert.rejects(createCustomerNativeSession(local.store,f.origin).verify(ticket,"123456",signal()), /OPERATION_RESULT_UNKNOWN/);
  assert.equal(f.family(),null);
  assert.equal(local.values.size,0);
});

test("native uncertain compensation retains exact received family until confirmed recovery", async t => {
  const f = await fixture(t);
  const local = storage();
  const put = local.store.put;
  let first = true;
  local.store.put = async (key,value) => {
    if(key === refreshKey && first){first=false;throw Error("synthetic storage failure");}
    await put(key,value);
  };
  f.revokeFailure(true);
  const native = createCustomerNativeSession(local.store,f.origin);
  await assert.rejects(native.verify(ticket,"123456",signal()), /storage failure/);
  assert.equal(local.values.get(accessKey),access);
  assert.equal(local.values.get(refreshKey),refresh);
  assert.equal(local.values.get(pendingKey),"issuing");
  assert.equal(f.family(),refresh);
  f.revokeFailure(false);
  assert.equal((await native.read(signal())).session,null);
  assert.equal(local.values.size,0);
});

test("native rejects wrong-role issued receipt and cancellation before dispatch", async t => {
  const f = await fixture(t);
  const local = storage();
  const native = createCustomerNativeSession(local.store,f.origin);
  await assert.rejects(native.verify(ticket,"123456",AbortSignal.abort()));
  assert.equal(f.calls.length,0);
  f.issuedRole("merchant");
  await assert.rejects(native.verify(ticket,"123456",signal()), /OWNER_RESPONSE_INVALID/);
  assert.equal(local.values.size,0);
  assert.equal(f.current(),null);
});

test("native storage acknowledgements resolve reported failures only by exact readback", async t => {
  const f = await fixture(t);
  const local = storage();
  const put = local.store.put;
  const remove = local.store.remove;
  local.store.put = async (key,value) => {
    await put(key,value);
    if (key === pendingKey) throw Error("synthetic lost write acknowledgement");
  };
  local.store.remove = async key => {
    await remove(key);
    if (key === pendingKey) throw Error("synthetic lost removal acknowledgement");
  };
  const native = createCustomerNativeSession(local.store,f.origin);
  assert.equal((await native.verify(ticket,"123456",signal())).actorId,actor);
  assert.equal(local.values.has(pendingKey),false);
  await put(bindingKey,JSON.stringify({origin:f.origin,actorId:"different-actor"}));
  await assert.rejects(native.read(signal()), /OWNER_RESPONSE_STALE/);
  assert.equal(local.values.get(accessKey),access);
  await put(bindingKey,JSON.stringify({origin:f.origin,actorId:actor}));
  await native.signOut(signal(), actor);
  assert.equal(local.values.size,0);
  assert.equal(f.family(),null);
});

test("native owner failure is retained only after current Identity readback", async t => {
  const f = await fixture(t);
  const local = storage();
  const native = createCustomerNativeSession(local.store, f.origin);
  await native.verify(ticket, "123456", signal());
  const failure = new Error("synthetic owner denial or unknown operation outcome");
  const count = () => f.calls.filter(call => call.path === ops.getVerifiedIdentitySession.path && call.method === "GET").length;
  const before = count();
  await assert.rejects(native.withRead(signal(), async () => { throw failure; }, actor), error => error === failure);
  assert.ok(count() >= before + 2);
  assert.equal((await native.withRead(signal(), async () => ({ actorId: actor }), actor)).kind, "ready");
  assert.deepEqual(await native.withRead(signal(), async () => ({ actorId: "other" }), actor), { kind: "unavailable" });
  assert.deepEqual(await native.withRead(signal(), async () => {
    f.retire();
    throw failure;
  }, actor), { kind: "signed-out" });
  assert.equal(local.values.size, 0);
});

test("verified logout rejects an unrelated actor before Web credential revocation", async t => {
  const f = await fixture(t);
  const result = await DELETE(request("DELETE", undefined, cookiePair(), { "X-Customer-Context": "fixture-other" }));
  assert.equal(result.status, 409);
  assert.equal(result.headers.getSetCookie().length, 0);
  assert.equal(f.calls.filter(c => c.method !== "GET").length, 0);
  assert.equal(f.current(), access);
  assert.equal(f.family(), refresh);
});

test("verified logout rejects a missing or malformed Web actor context", async t => {
  const f = await fixture(t);
  for (const headers of [{}, { "X-Customer-Context": "%61" }, { "X-Customer-Context": "%FF" }]) {
    const result = await DELETE(request("DELETE", undefined, cookiePair(), headers));
    assert.equal(result.status, 400);
    assert.equal(result.headers.getSetCookie().length, 0);
  }
  assert.equal(f.calls.length, 0);
  assert.equal(f.current(), access);
  assert.equal(f.family(), refresh);
});

test("verified logout rejects a stale native actor without changing storage or Identity", async t => {
  const f = await fixture(t);
  const local = storage({ [accessKey]: access, [refreshKey]: refresh,
    [bindingKey]: JSON.stringify({ origin: f.origin, actorId: actor }) });
  const before = [...local.values];
  const native = createCustomerNativeSession(local.store, f.origin);
  await assert.rejects(native.signOut(signal(), "fixture-other"), { code: "CUSTOMER_CONTEXT_CHANGED" });
  assert.deepEqual([...local.values], before);
  assert.equal(f.calls.filter(c => c.method !== "GET").length, 0);
  assert.equal(f.current(), access);
  assert.equal(f.family(), refresh);
});

test("logout uses scoped refresh authority after access expiry without rotation or foreign revocation", async t => {
  for (const savedAccess of [undefined, token(6)]) {
    const f = await fixture(t);
    const cookies = savedAccess === undefined ? customerRefreshCookieName(cookieOwner()) + "=" + refresh : cookiePair(savedAccess);
    f.foreignFamily("fixture-other");
    const wrong = await DELETE(request("DELETE", undefined, cookies, { "X-Customer-Context": actor }));
    assert.equal(wrong.status, 409);
    assert.deepEqual(await wrong.json(), { code: "CUSTOMER_CONTEXT_CHANGED" });
    assert.equal(wrong.headers.getSetCookie().length, 0);
    assert.equal(f.family(), refresh);
    f.foreignFamily(actor, "merchant");
    const wrongRole = await DELETE(request("DELETE", undefined, cookies, { "X-Customer-Context": actor }));
    assert.equal(wrongRole.status, 409);
    assert.equal(f.family(), refresh);
    f.foreignFamily(actor);
    f.revokeFailure(true);
    const outage = await DELETE(request("DELETE", undefined, cookies, { "X-Customer-Context": actor }));
    assert.equal(outage.status, 503);
    assert.equal(outage.headers.getSetCookie().length, 0);
    assert.equal(f.family(), refresh);
    f.revokeFailure(false);
    const result = await DELETE(request("DELETE", undefined, cookies, { "X-Customer-Context": actor }));
    assert.equal(result.status, 204);
    assert.ok(result.headers.getSetCookie().every(value => value.endsWith("Max-Age=0")));
    assert.equal(f.family(), null);
    assert.equal(f.current(), null);
    assert.ok(!f.calls.some(c => c.method === "POST" || c.method === "DELETE" && c.path !== ops.revokePersistentIdentitySession.path));
  }
});

test("native logout retires refresh-only or expired access with the bound actor and role", async t => {
  for (const savedAccess of [undefined, token(6)]) {
    const f = await fixture(t);
    const binding = JSON.stringify({ origin: f.origin, actorId: actor });
    const local = storage({ [refreshKey]: refresh, [bindingKey]: binding,
      ...(savedAccess === undefined ? {} : { [accessKey]: savedAccess }) });
    const native = createCustomerNativeSession(local.store, f.origin);
    f.foreignFamily("fixture-other");
    await assert.rejects(native.signOut(signal(), actor), { code: "CUSTOMER_CONTEXT_CHANGED" });
    assert.equal(local.values.get(refreshKey), refresh);
    assert.equal(f.family(), refresh);
    f.foreignFamily(actor);
    await native.signOut(signal(), actor);
    assert.equal(local.values.size, 0);
    assert.equal(f.family(), null);
    assert.ok(!f.calls.some(c => c.method === "POST"));
  }
});

test("verified native logout rechecks the actual owner, cancellation and exact credential snapshot", async t => {
  const f = await fixture(t);
  const binding = JSON.stringify({ origin: f.origin, actorId: actor });
  const local = storage({ [accessKey]: access, [refreshKey]: refresh, [bindingKey]: binding });
  const native = createCustomerNativeSession(local.store, f.origin);
  await assert.rejects(native.signOut(AbortSignal.abort(), actor));
  await assert.rejects(native.signOut(signal(), undefined), { code: "CUSTOMER_CONTEXT_CHANGED" });
  assert.equal(f.calls.length, 0);
  f.wrongRole();
  await assert.rejects(native.signOut(signal(), actor), { code: "CUSTOMER_CONTEXT_CHANGED" });
  assert.equal(local.values.has(pendingKey), false);
  assert.equal(f.calls.filter(c => c.method !== "GET").length, 0);
  assert.equal(f.family(), refresh);
});

test("verified native logout rejects a changed snapshot before creating a recovery marker", async t => {
  const f = await fixture(t);
  const binding = JSON.stringify({ origin: f.origin, actorId: actor });
  const local = storage({ [accessKey]: access, [refreshKey]: refresh, [bindingKey]: binding });
  const get = local.store.get;
  let reads = 0;
  local.store.get = async key => {
    if (key === accessKey && ++reads === 2) local.values.set(bindingKey,
      JSON.stringify({ origin: f.origin, actorId: "fixture-other" }));
    return get(key);
  };
  const native = createCustomerNativeSession(local.store, f.origin);
  await assert.rejects(native.signOut(signal(), actor), { code: "CUSTOMER_CONTEXT_CHANGED" });
  assert.equal(local.values.has(pendingKey), false);
  assert.equal(f.calls.filter(c => c.method !== "GET").length, 0);
  assert.equal(f.family(), refresh);
});

test("verified browser logout transports the exact actor under the existing credential lock without changing admission", async t => {
  const { signOutCustomer, readCustomerAdmission, requestCustomerCode, verifyCustomerCode } =
    await import("./customer-session-transport.web.ts");
  const f = await fixture(t);
  const priorLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: browser } });
  t.after(() => { if (priorLocation) Object.defineProperty(globalThis, "location", priorLocation); else Reflect.deleteProperty(globalThis, "location"); });
  const previous = Object.getOwnPropertyDescriptor(navigator, "locks");
  let locks = 0;
  Object.defineProperty(navigator, "locks", { configurable: true, value: {
    request: async (name, options, run) => {
      assert.equal(name, "bthwani.customer.session");
      assert.equal(options.mode, "exclusive");
      locks++;
      return run();
    },
  } });
  t.after(() => {
    if (previous) Object.defineProperty(navigator, "locks", previous);
    else Reflect.deleteProperty(navigator, "locks");
  });
  const originalFetch = globalThis.fetch;
  let cookies;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url !== "/api/customer-auth") {
      if (url === f.origin + ops.issueCustomerPhoneChallenge.path) {
        assert.equal(init.credentials, "omit");
        assert.equal(new Headers(init.headers).has("Authorization"), false);
        assert.equal(new Headers(init.headers).has("Cookie"), false);
        assert.deepEqual(JSON.parse(init.body), { phone: "+967770000001" });
      }
      return originalFetch(url, init);
    }
    const context = new Headers(init.headers).get("X-Customer-Context");
    assert.equal(context !== null, init.method === "DELETE" || (init.method === "POST" && JSON.parse(init.body).refresh === true));
    const input = request(init.method, init.body === undefined ? undefined : JSON.parse(init.body), cookies,
      context === null ? {} : { "X-Customer-Context": context });
    const result = await ({ GET, POST, DELETE })[init.method](input);
    const received = result.headers.getSetCookie();
    if (received.length) cookies = received.every(value => value.endsWith("Max-Age=0")) ? undefined :
      received.map(value => value.split(";")[0]).join("; ");
    return result;
  });
  await assert.rejects(signOutCustomer(signal(), undefined), { code: "CUSTOMER_CONTEXT_CHANGED" });
  assert.equal(locks, 0);
  assert.deepEqual(await readCustomerAdmission(signal()), { enabled: true, session: null });
  assert.equal(await requestCustomerCode("+967770000001", signal()), ticket);
  assert.equal(f.calls.filter(call => call.path === ops.issueCustomerPhoneChallenge.path).length, 1);
  assert.equal((await verifyCustomerCode(ticket, "123456", signal())).actorId, actor);
  await assert.rejects(requestCustomerCode("+967770000001", signal()), { code: "SIGN_OUT_REQUIRED" });
  assert.equal(f.calls.filter(call => call.path === ops.issueCustomerPhoneChallenge.path).length, 1);
  assert.equal((await readCustomerAdmission(signal())).session.actorId, actor);
  f.short();
  assert.equal((await readCustomerAdmission(signal())).session.actorId, actor);
  assert.equal(f.family(), nextRefresh);
  await assert.rejects(signOutCustomer(signal(), "fixture-other"), { code: "CUSTOMER_CONTEXT_CHANGED" });
  assert.equal(f.family(), nextRefresh);
  await signOutCustomer(signal(), actor);
  assert.equal(locks, 8);
  assert.equal(f.family(), null);
});

test("foreign-environment and legacy browser cookies never reach the selected Identity owner", async t => {
  const owner = await fixture(t);
  const prior = "http://127.0.0.1:3201";
  const old = customerCookieName(prior) + "=" + access + "; " +
    customerRefreshCookieName(prior) + "=" + refresh + "; bthwani_customer_auth=" + access;
  const result = await GET(request("GET", undefined, old));
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { enabled: true, session: null, renewalRequired: false });
  assert.equal(result.headers.getSetCookie().length, 0);
  assert.equal(owner.calls.length, 0);
});

test("direct browser challenge refuses invalid topology, pending session and elapsed owner receipt", async t => {
  const { requestCustomerCode } = await import("./customer-session-transport.web.ts");
  const f = await fixture(t);
  const priorLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
  const priorLocks = Object.getOwnPropertyDescriptor(navigator, "locks");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: browser } });
  Object.defineProperty(navigator, "locks", { configurable: true, value: {
    request: async (_name, options, run) => {
      assert.equal(options.mode, "exclusive");
      options.signal.throwIfAborted();
      return run();
    },
  } });
  t.after(() => {
    if (priorLocation) Object.defineProperty(globalThis, "location", priorLocation); else Reflect.deleteProperty(globalThis, "location");
    if (priorLocks) Object.defineProperty(navigator, "locks", priorLocks); else Reflect.deleteProperty(navigator, "locks");
  });
  let pending = false, observations = 0, commands = 0, now = 100;
  t.mock.method(performance, "now", () => now);
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const headers = { "Cache-Control": "no-store" };
    if (url === "/api/customer-auth") {
      observations++;
      assert.equal(init.method, "GET");
      assert.equal(init.body, undefined);
      return Response.json({ enabled: true, session: null, renewalRequired: pending }, { headers });
    }
    commands++;
    assert.equal(url, f.origin + ops.issueCustomerPhoneChallenge.path);
    assert.equal(init.credentials, "omit");
    assert.equal(new Headers(init.headers).has("Authorization"), false);
    now += 10001;
    return Response.json({ ticket }, { status: 201, headers });
  });
  process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_IDENTITY_ORIGIN = browser;
  await assert.rejects(requestCustomerCode("+967770000001", signal()), { code: "OWNER_UNAVAILABLE" });
  assert.equal(observations, 0);
  assert.equal(commands, 0);
  process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_IDENTITY_ORIGIN = f.origin;
  pending = true;
  await assert.rejects(requestCustomerCode("+967770000001", signal()), { code: "SIGN_OUT_REQUIRED" });
  assert.equal(commands, 0);
  pending = false;
  await assert.rejects(requestCustomerCode("+967770000001", signal()), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(commands, 1);
});

test("browser session receipts cannot establish outcomes after the dispatch deadline", async t => {
  const { signOutCustomer, readCustomerAdmission, verifyCustomerCode } =
    await import("./customer-session-transport.web.ts");
  const previous = Object.getOwnPropertyDescriptor(navigator, "locks");
  Object.defineProperty(navigator, "locks", { configurable: true, value: {
    request: async (_name, _options, run) => run(),
  } });
  t.after(() => {
    if (previous) Object.defineProperty(navigator, "locks", previous);
    else Reflect.deleteProperty(navigator, "locks");
  });
  let now = 100;
  t.mock.method(performance, "now", () => now);
  let response;
  t.mock.method(globalThis, "fetch", async () => {
    now += 15001;
    return response;
  });
  const json = (status, document) => Response.json(document, { status, headers: { "Cache-Control": "no-store" } });
  const cases = [
    ["read", () => readCustomerAdmission(signal()), () => json(200, { enabled: true, session: session(), renewalRequired: false }), "OWNER_NETWORK_UNAVAILABLE"],
    ["verification", () => verifyCustomerCode(ticket, "123456", signal()), () => json(200, { session: session() }), "OPERATION_RESULT_UNKNOWN"],
    ["logout", () => signOutCustomer(signal(), actor), () => new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } }), "OPERATION_RESULT_UNKNOWN"],
    ["denial", () => signOutCustomer(signal(), actor), () => json(409, { code: "CUSTOMER_CONTEXT_CHANGED" }), "OPERATION_RESULT_UNKNOWN"],
  ];
  for (const [name, call, reply, code] of cases) {
    await t.test(name, async () => {
      response = reply();
      await assert.rejects(call(), { code });
    });
  }
});


test("browser session lifetime bounds stalled headers and discards late bodies", async t => {
  const { signOutCustomer, readCustomerAdmission } = await import("./customer-session-transport.web.ts");
  const previous = Object.getOwnPropertyDescriptor(navigator, "locks");
  let active = 0;
  Object.defineProperty(navigator, "locks", { configurable: true, value: {
    request: async (_name, _options, run) => {
      active++;
      try { return await run(); } finally { active--; }
    },
  } });
  t.after(() => {
    if (previous) Object.defineProperty(navigator, "locks", previous);
    else Reflect.deleteProperty(navigator, "locks");
  });
  const nativeTimer = globalThis.setTimeout;
  let expire;
  t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => {
    if (delay === 15000) expire = callback;
    return nativeTimer(callback, delay, ...args);
  });
  let release;
  t.mock.method(globalThis, "fetch", () => new Promise(resolve => { release = resolve; }));
  const pending = signOutCustomer(signal(), actor);
  assert.equal(active, 1);
  expire();
  await assert.rejects(pending, { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(active, 0);
  let discarded = false;
  release(new Response(new ReadableStream({ cancel() { discarded = true; } }), {
    status: 409, headers: { "Cache-Control": "no-store", "Content-Type": "application/json" },
  }));
  await Promise.resolve();
  assert.equal(discarded, true);

  const caller = new AbortController();
  const reading = readCustomerAdmission(caller.signal);
  caller.abort();
  await assert.rejects(reading, { code: "OWNER_NETWORK_UNAVAILABLE" });
  assert.equal(active, 0);
  release(Response.json({ enabled: true, session: null, renewalRequired: false }, { headers: { "Cache-Control": "no-store" } }));

  const leaving = new AbortController();
  const writing = signOutCustomer(leaving.signal, actor);
  leaving.abort();
  assert.equal(active, 1);
  release(new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } }));
  await assert.rejects(writing, { name: "AbortError" });
  assert.equal(active, 0);
});

test("native recovery never retires another actor or role under any installed marker", async t => {
  for (const marker of ["issuing", "refreshing", "owner-denied", "sign-out"]) {
    for (const [id, role] of [["fixture-other", "customer"], [actor, "merchant"]]) {
      const f = await fixture(t);
      f.foreignFamily(id, role);
      const local = storage({ [accessKey]: access, [refreshKey]: refresh,
        [bindingKey]: JSON.stringify({ origin: f.origin, actorId: actor }), [pendingKey]: marker });
      const before = [...local.values];
      const native = createCustomerNativeSession(local.store, f.origin);
      await assert.rejects(native.read(signal()), { code: "CUSTOMER_CONTEXT_CHANGED" });
      assert.deepEqual([...local.values], before);
      assert.equal(f.family(), refresh);
      assert.equal(f.current(), access);
      assert.equal(f.calls.filter(c => c.method === "DELETE" && c.path === ops.getVerifiedIdentitySession.path).length, 0);
    }
  }
});

test("native rejected rotation cannot retire a foreign family on the next passive read", async t => {
  const f = await fixture(t);
  f.short();
  f.foreignFamily("fixture-other");
  const local = storage({ [accessKey]: access, [refreshKey]: refresh,
    [bindingKey]: JSON.stringify({ origin: f.origin, actorId: actor }) });
  const native = createCustomerNativeSession(local.store, f.origin);
  await assert.rejects(native.read(signal()), { code: "SESSION_CONTEXT_CHANGED" });
  assert.equal(local.values.get(pendingKey), "refreshing");
  const retained = [...local.values];
  await assert.rejects(native.read(signal()), { code: "CUSTOMER_CONTEXT_CHANGED" });
  assert.deepEqual([...local.values], retained);
  assert.equal(f.family(), refresh);
  assert.equal(f.current(), access);
  assert.equal(f.calls.filter(c => c.method === "POST").length, 1);
  assert.equal(f.calls.filter(c => c.method === "DELETE" && c.path === ops.getVerifiedIdentitySession.path).length, 0);
});

test("native recovery rechecks installed credentials before dispatch and before removal", async t => {
  for (const phase of ["before dispatch", "after owner retirement"]) {
    await t.test(phase, async st => {
      const f = await fixture(st);
      const local = storage({ [accessKey]: access, [refreshKey]: refresh,
        [bindingKey]: JSON.stringify({ origin: f.origin, actorId: actor }), [pendingKey]: "refreshing" });
      const get = local.store.get;
      const nextBinding = JSON.stringify({ origin: f.origin, actorId: "fixture-other" });
      let changed = false;
      local.store.get = async key => {
        if (!changed && (phase === "before dispatch" ? f.calls.some(c => c.method === "GET") :
            f.calls.some(c => c.method === "DELETE"))) {
          changed = true;
          local.values.set(bindingKey, nextBinding);
          local.values.set(accessKey, nextAccess);
          local.values.set(refreshKey, nextRefresh);
        }
        return get(key);
      };
      await assert.rejects(createCustomerNativeSession(local.store, f.origin).read(signal()), { code: "OWNER_RESPONSE_STALE" });
      assert.equal(local.values.get(bindingKey), nextBinding);
      assert.equal(local.values.get(accessKey), nextAccess);
      assert.equal(local.values.get(refreshKey), nextRefresh);
      assert.equal(local.values.get(pendingKey), "refreshing");
      assert.equal(f.calls.filter(c => c.method === "DELETE").length, phase === "before dispatch" ? 0 : 1);
      assert.equal(f.family(), phase === "before dispatch" ? refresh : null);
    });
  }
});

test("native recovery retires a matching family once without a second access revocation", async t => {
  const f = await fixture(t);
  const local = storage({ [accessKey]: access, [refreshKey]: refresh,
    [bindingKey]: JSON.stringify({ origin: f.origin, actorId: actor }), [pendingKey]: "refreshing" });
  assert.equal((await createCustomerNativeSession(local.store, f.origin).read(signal())).session, null);
  assert.equal(local.values.size, 0);
  assert.equal(f.family(), null);
  assert.equal(f.current(), null);
  const writes = f.calls.filter(c => c.method !== "GET");
  assert.equal(writes.length, 1);
  assert.equal(writes[0].path, ops.revokePersistentIdentitySession.path);
});

test("Web cannot renew a legacy refresh-only family without a verified actor expectation", async t => {
  const f = await fixture(t);
  f.foreignFamily("fixture-other");
  const saved = customerRefreshCookieName(cookieOwner()) + "=" + refresh;
  const response = await POST(request("POST", { refresh: true }, saved));
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { code: "CUSTOMER_CONTEXT_CHANGED" });
  assert.equal(response.headers.getSetCookie().length, 0);
  assert.equal(f.calls.length, 0);
  assert.equal(f.family(), refresh);
});

test("Web issued credentials retain a matching owner and actor after access expiry", async t => {
  const f = await fixture(t);
  const login = await POST(request("POST", { ticket, code: "123456" }));
  assert.equal(login.status, 200);
  const pair = login.headers.getSetCookie().map(value => value.split(";")[0]);
  assert.deepEqual(readCustomerCookies(request("GET", undefined, pair.join("; ")), f.origin), { access, refresh, actorId: actor });
  const onlyRefresh = pair[1];
  for (const [id, role] of [["fixture-other", "customer"], [actor, "merchant"]]) {
    f.foreignFamily(id, role);
    for (const saved of [pair.join("; "), onlyRefresh]) {
      f.short();
      const rejected = await POST(request("POST", { refresh: true }, saved));
      assert.equal(rejected.status, 409);
      assert.deepEqual(await rejected.json(), { code: "CUSTOMER_CONTEXT_CHANGED" });
      assert.equal(rejected.headers.getSetCookie().length, 0);
      assert.equal(f.family(), refresh);
      assert.equal(f.current(), access);
    }
  }
  f.foreignFamily(actor);
  const renewed = await POST(request("POST", { refresh: true }, onlyRefresh));
  assert.equal(renewed.status, 200);
  assert.equal((await renewed.json()).session.actorId, actor);
  assert.equal(f.family(), nextRefresh);
  const renewedCookies = renewed.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
  assert.deepEqual(readCustomerCookies(request("GET", undefined, renewedCookies), f.origin), {access: nextAccess, refresh: nextRefresh, actorId: actor});
});

test("Web rejects mixed installed cookie context and preserves the legacy transition", async t => {
  const f = await fixture(t);
  const bound = (name, token, id, origin = f.origin) => name + "=" + token + "|" + encodeURIComponent(origin) + "|" + encodeURIComponent(id);
  const a = bound(customerCookieName(f.origin), access, actor);
  const r = bound(customerRefreshCookieName(f.origin), refresh, actor);
  for (const saved of [a + "; " + bound(customerRefreshCookieName(f.origin), refresh, "fixture-other"),
    a + "; " + customerRefreshCookieName(f.origin) + "=" + refresh,
    a + "; " + bound(customerRefreshCookieName(f.origin), refresh, actor, "http://localhost:3211"),
    r + "; " + r]) {
    assert.equal((await GET(request("GET", undefined, saved))).status, 400);
    assert.equal((await POST(request("POST", { refresh: true }, saved))).status, 400);
  }
  assert.equal(f.calls.length, 0);
  f.short();
  const transition = await POST(request("POST", {refresh: true}, cookiePair()));
  assert.equal(transition.status, 200);
  const saved = transition.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
  assert.deepEqual(readCustomerCookies(request("GET", undefined, saved), f.origin), {access: nextAccess, refresh: nextRefresh, actorId: actor});
  const rejected = await DELETE(request("DELETE", undefined, saved, {"X-Customer-Context":"fixture-other"}));
  assert.equal(rejected.status, 409);
  assert.equal(rejected.headers.getSetCookie().length, 0);
  assert.equal(f.family(), nextRefresh);
});

test("Web renewal retains the observed actor expectation across the credential mutation", async t => {
  const f = await fixture(t);
  const login = await POST(request("POST", {ticket, code: "123456"}));
  const saved = login.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
  f.short();
  const prior = f.calls.length;
  const changed = await POST(request("POST", {refresh: true}, saved, {"X-Customer-Context":"fixture-other"}));
  assert.equal(changed.status, 409);
  assert.equal(changed.headers.getSetCookie().length, 0);
  assert.equal(f.calls.length, prior);
  const malformed = await POST(request("POST", {refresh: true}, saved, {"X-Customer-Context":"%61"}));
  assert.equal(malformed.status, 400);
  assert.equal(f.calls.length, prior);
  const renewed = await POST(request("POST", {refresh: true}, saved, {"X-Customer-Context":actor}));
  assert.equal(renewed.status, 200);
  assert.equal((await renewed.json()).session.actorId, actor);
});
