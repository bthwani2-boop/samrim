import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { identityOperations } from "@bthwani/identity";
import { GET } from "../../../app/api/customer-auth/carts+api.ts";
import { customerCookieName } from "../access/customer-session-cookie.ts";
import { readVerifiedCartDirectory, verifyCartDirectorySession } from "./cart-directory-transport.web.ts";

const actorId = "synthetic-customer";
const token = Buffer.alloc(32, 14).toString("base64url");
const browser = "http://localhost:18101";
const path = "/api/customer-auth/carts";
const session = () => ({ actorId, role: "customer", sessionExpiresAt: new Date(Date.now() + 120000).toISOString() });
const cart = { storeId: "store-b", storeName: "Synthetic Store", version: 1, lineCount: 1 };
const page = { actorId, carts: [cart] };
const signal = () => AbortSignal.timeout(5000);
function json(value, status = 200) {
  return Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
}
function request(query = "", extra = {}) {
  return new Request(browser + path + query, { headers: {
    Host: new URL(browser).host, "Sec-Fetch-Site": "same-origin",
    Cookie: customerCookieName + "=" + token, "X-Customer-Context": actorId, ...extra,
  } });
}
async function listen(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  return "http://127.0.0.1:" + server.address().port;
}
async function owners(t, activeActor = actorId) {
  let current = { ...session(), actorId: activeActor };
  let value = { ...page, actorId: activeActor };
  let revoked = false;
  let revokeAfter = false;
  let status = 200;
  const calls = [];
  const identityCalls = [];
  function send(res, code, data) {
    res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(data));
  }
  const identity = await listen(t, (req, res) => {
    identityCalls.push(req.url);
    assert.equal(req.url, identityOperations.getVerifiedIdentitySession.path);
    assert.equal(req.headers.authorization, "Bearer " + token);
    return revoked ? send(res, 401, { error: "UNAUTHORIZED" }) : send(res, 200, current);
  });
  const owner = await listen(t, (req, res) => {
    calls.push([req.method, req.url]);
    assert.equal(req.headers.authorization, "Bearer " + token);
    if (revokeAfter) revoked = true;
    return send(res, status, value);
  });
  const config = {
    BTHWANI_ISOLATED_TEST_MODE: "true", BTHWANI_ISOLATED_CUSTOMER_WEB_ORIGIN: browser,
    BTHWANI_ISOLATED_IDENTITY_ORIGIN: identity, BTHWANI_ISOLATED_DSH_ORIGIN: owner,
  };
  const previous = Object.fromEntries(Object.keys(config).map(key => [key, process.env[key]]));
  Object.assign(process.env, config);
  t.after(() => { for (const [key, val] of Object.entries(previous)) { if (val === undefined) delete process.env[key]; else process.env[key] = val; } });
  return { calls, identityCalls, identity, owner, setValue: v => { value = v; },
    setRole: role => { current = { ...session(), role }; },
    setStatus: code => { status = code; }, revokeAfter: () => { revokeAfter = true; } };
}

test("directory route uses exact real SDK HTTP read and preserves owner page", async t => {
  const f = await owners(t);
  const reply = await GET(request("?after=store-a"));
  assert.equal(reply.status, 200);
  assert.equal(reply.headers.get("Cache-Control"), "no-store");
  assert.equal(reply.headers.get("Set-Cookie"), null);
  assert.deepEqual(await reply.json(), page);
  f.setValue({ actorId, carts: [] });
  assert.deepEqual(await (await GET(request())).json(), { actorId, carts: [] });
  assert.deepEqual(f.calls, [["GET", "/v1/carts?after=store-a"], ["GET", "/v1/carts"]]);
  assert.equal(f.identityCalls.length, 4);
});

test("directory denies invalid selectors, destination, credentials and role before owner dispatch", async t => {
  const f = await owners(t);
  for (const query of ["?after=", "?after=UPPER", "?after=../store", "?after=a&after=b", "?actorId=other"]) {
    assert.equal((await GET(request(query))).status, 400);
  }
  for (const extra of [{ Host: "foreign.invalid" }, { Origin: "http://foreign.invalid" },
    { "Sec-Fetch-Site": "cross-site" }, { Authorization: "Bearer caller" }, { "X-Actor-Id": "other" }]) {
    assert.equal((await GET(request("", extra))).status, 403);
  }
  assert.equal((await GET(request("", { Cookie: "" }))).status, 401);
  assert.equal((await GET(request("", { Cookie: customerCookieName + "=invalid" }))).status, 400);
  assert.equal((await GET(request("", { "X-Customer-Context": "other" }))).status, 403);
  f.setRole("merchant");
  assert.equal((await GET(request())).status, 403);
  process.env.BTHWANI_ISOLATED_DSH_ORIGIN = f.identity;
  assert.equal((await GET(request())).status, 503);
  assert.equal(f.calls.length, 0);
});

test("directory rejects wrong actor, stale cursor, owner outage and post-read revocation", async t => {
  const f = await owners(t);
  f.setValue({ ...page, actorId: "other" });
  assert.equal((await GET(request())).status, 503);
  f.setValue(page);
  assert.equal((await GET(request("?after=store-b"))).status, 503);
  f.setStatus(503);
  assert.equal((await GET(request())).status, 503);
  f.setStatus(200);
  f.revokeAfter();
  const reply = await GET(request());
  assert.equal(reply.status, 401);
  assert.deepEqual(await reply.json(), { error: "UNAUTHORIZED" });
});

function browserSession(t, initial = session()) {
  let current = initial;
  let enabled = true;
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: { request: async (_key, _options, run) => run() } } });
  t.after(() => { if (original) Object.defineProperty(globalThis, "navigator", original); else delete globalThis.navigator; });
  return { state: () => json({ enabled, session: current, renewalRequired: false }),
    setSession: next => { current = next; }, disable: () => { enabled = false; current = null; } };
}

test("browser binds same actor, earliest expiry and exact request with no bearer", async t => {
  const f = await owners(t);
  const first = session();
  const shorter = { ...first, sessionExpiresAt: new Date(Date.now() + 60000).toISOString() };
  const state = browserSession(t, first);
  const original = globalThis.fetch;
  let changeActor = false;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === "/api/customer-auth") return state.state();
    if (typeof url === "string" && url.startsWith(path)) {
      assert.equal(init.method, "GET");
      assert.equal(init.credentials, "same-origin");
      assert.equal(init.redirect, "error");
      assert.equal(init.cache, "no-store");
      assert.deepEqual(init.headers, { "X-Customer-Context": actorId });
      const result = await GET(request(url.slice(path.length), init.headers));
      state.setSession(changeActor ? { ...shorter, actorId: "other" } : shorter);
      return result;
    }
    return original(url, init);
  });
  assert.deepEqual(await readVerifiedCartDirectory(signal(), "store-a", actorId),
    { value: page, expiresAt: Date.parse(shorter.sessionExpiresAt) });
  assert.equal((await verifyCartDirectorySession(signal(), actorId)).actorId, actorId);
  changeActor = true;
  await assert.rejects(readVerifiedCartDirectory(signal(), undefined, actorId), { code: "UNAUTHORIZED" });
  assert.equal(f.calls.length, 2);
});

test("browser denies invalid cursor, disabled or absent admission and malformed or cacheable response", async t => {
  const state = browserSession(t);
  let reply = json(page);
  let reads = 0;
  t.mock.method(globalThis, "fetch", async url => {
    if (url === "/api/customer-auth") return state.state();
    reads++;
    return reply;
  });
  await assert.rejects(readVerifiedCartDirectory(signal(), "../store"), { code: "INVALID_REQUEST" });
  state.setSession(null);
  await assert.rejects(readVerifiedCartDirectory(signal()), { code: "UNAUTHORIZED" });
  state.setSession(session());
  assert.equal(reads, 0);
  for (const bad of [
    new Response(null, { status: 401 }), new Response(null, { status: 503 }),
    Response.json(page), json({ ...page, actorId: "foreign" }),
    new Response("{}", { headers: { "Cache-Control": "no-store", "Content-Type": "text/plain" } }),
    new Response("{}", { headers: { "Cache-Control": "no-store", "Content-Type": "application/json", "Content-Length": "32769" } }),
  ]) {
    reply = bad;
    await assert.rejects(readVerifiedCartDirectory(signal()));
  }
  state.disable();
  await assert.rejects(readVerifiedCartDirectory(signal()), { code: "OWNER_UNAVAILABLE" });
});

test("browser abort settles stalled admission and late owner response cannot publish", async t => {
  const state = browserSession(t);
  let release;
  let ownerReads = 0;
  let stallAdmission = true;
  let late;
  let dispatched;
  const sent = new Promise(resolve => { dispatched = resolve; });
  t.mock.method(globalThis, "fetch", async url => {
    if (url === "/api/customer-auth") return stallAdmission ? new Promise(resolve => { release = resolve; }) : state.state();
    ownerReads++;
    dispatched();
    return new Promise(resolve => { late = resolve; });
  });
  const first = new AbortController();
  const pending = readVerifiedCartDirectory(first.signal);
  await new Promise(resolve => setImmediate(resolve));
  first.abort();
  await assert.rejects(pending, { name: "AbortError" });
  release(state.state());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ownerReads, 0);
  stallAdmission = false;
  const second = new AbortController();
  const requestPending = readVerifiedCartDirectory(second.signal);
  await sent;
  second.abort();
  await assert.rejects(requestPending, { name: "AbortError" });
  let cancelled = false;
  late(new Response(new ReadableStream({ cancel() { cancelled = true; } }), {
    headers: { "Cache-Control": "no-store", "Content-Type": "application/json" },
  }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cancelled, true);
});

test("browser deadline settles noncooperative admission and admits subsequent independent reads", async t => {
  const state = browserSession(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let release;
  let stall = true;
  let calls = 0;
  t.mock.method(globalThis, "fetch", async url => {
    if (url === "/api/customer-auth") return stall ? new Promise(resolve => { release = resolve; }) : state.state();
    calls++;
    return json(page);
  });
  const operation = readVerifiedCartDirectory(new AbortController().signal);
  const rejection = assert.rejects(operation, { code: "OWNER_UNAVAILABLE" });
  t.mock.timers.tick(12000);
  await rejection;
  release(state.state());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 0);
  stall = false;
  assert.deepEqual((await readVerifiedCartDirectory(new AbortController().signal)).value, page);
  assert.equal(calls, 1);
});

test("browser refuses an expired initial proof even after a fresh same-actor session", async t => {
  const start = Date.now();
  const state = browserSession(t, { ...session(), sessionExpiresAt: new Date(start + 1000).toISOString() });
  let now = start;
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "fetch", async url => {
    if (url === "/api/customer-auth") return state.state();
    now = start + 1001;
    state.setSession({ ...session(), sessionExpiresAt: new Date(start + 60000).toISOString() });
    return json(page);
  });
  await assert.rejects(readVerifiedCartDirectory(signal()), { code: "UNAUTHORIZED" });
});


test("directory Web context round-trips a verified Unicode actor without accepting alternate wire spellings", async t => {
  const unicode = "عميل😀%";
  const f = await owners(t, unicode);
  const state = browserSession(t, { ...session(), actorId: unicode });
  const encoded = encodeURIComponent(unicode);
  for (const invalid of ["%", "%FF", "%73ynthetic-customer", encoded.toLowerCase(), encoded + ",foreign"]) {
    const result = await GET(request("", { "X-Customer-Context": invalid }));
    assert.equal(result.status, 400);
  }
  assert.equal(f.identityCalls.length, 0);
  assert.equal(f.calls.length, 0);
  assert.equal((await GET(request("", { "X-Customer-Context": encodeURIComponent("foreign") }))).status, 403);
  const original = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === "/api/customer-auth") return state.state();
    if (typeof url === "string" && url.startsWith(path)) {
      assert.equal(new Headers(init.headers).get("X-Customer-Context"), encoded);
      return GET(request(url.slice(path.length), init.headers));
    }
    return original(url, init);
  });
  const result = await readVerifiedCartDirectory(signal(), undefined, unicode);
  assert.deepEqual(result.value, { ...page, actorId: unicode });
  assert.equal(f.calls.length, 1);
});
