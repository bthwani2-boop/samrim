import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { IdentityClientError, identityOperations, readVerifiedIdentitySession } from "@bthwani/identity";
import { GET } from "../../../app/api/customer-auth/carts+api.ts";
import { customerCookieName } from "../access/customer-session-cookie.ts";
import { signOutCustomer, verifyCustomerCode } from "../access/customer-session-transport.web.ts";
import { createCartDirectoryTransport, createNativeCartDirectoryTransport } from "./cart-directory-session.ts";
import { readVerifiedCartDirectory, verifyCartDirectorySession } from "./cart-directory-transport.web.ts";

const cookieOwner = () => process.env.BTHWANI_ISOLATED_IDENTITY_ORIGIN ?? "http://127.0.0.1:18102";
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
    Cookie: customerCookieName(cookieOwner()) + "=" + token + "|" + encodeURIComponent(cookieOwner()) + "|" + encodeURIComponent(actorId), "X-Customer-Context": actorId, ...extra,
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
  let nextActor;
  let identityStatus = 200;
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
    if (revoked || identityStatus === 401) res.setHeader("WWW-Authenticate", 'Bearer realm="identity"');
    return revoked ? send(res, 401, { error: "UNAUTHORIZED" }) : send(res, identityStatus, identityStatus === 200 ? current : { error: "OWNER_UNAVAILABLE" });
  });
  const owner = await listen(t, (req, res) => {
    calls.push([req.method, req.url]);
    assert.equal(req.headers.authorization, "Bearer " + token);
    if (revokeAfter) revoked = true;
    if (nextActor !== undefined) current = { ...current, actorId: nextActor };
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
    switchAfter: actor => { nextActor = actor; }, setIdentityStatus: code => { identityStatus = code; },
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
  assert.equal((await GET(request("", { Cookie: customerCookieName(cookieOwner()) + "=invalid" }))).status, 400);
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

test("isolated Customer login and directory use Identity and DSH directly with one family", async t => {
  browserSession(t);
  const identity = "http://identity.bthwani.localhost:3211";
  const owner = "http://dsh.bthwani.localhost:3212";
  const priorLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
  const priorIdentity = process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN;
  const priorDSH = process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN;
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://customer.bthwani.localhost:8081" } });
  process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN = identity;
  process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN = owner;
  t.after(() => {
    if (priorLocation) Object.defineProperty(globalThis, "location", priorLocation);
    else Reflect.deleteProperty(globalThis, "location");
    if (priorIdentity === undefined) delete process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN;
    else process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN = priorIdentity;
    if (priorDSH === undefined) delete process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN;
    else process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN = priorDSH;
  });
  const first = "12345678-1234-4234-8234-123456789abc";
  const other = "12345678-1234-4234-8234-123456789abd";
  let principal = session();
  const grant = Buffer.alloc(68, 9).toString("base64url");
  let installed = null;
  let replaceOnRead = false;
  let directoryReads = 0;
  let failRead = false;
  let revokeOnRead = false;
  let shorterExpiry;
  const state = () => ({ enabled: true, session: installed ? principal : null, familyId: installed, renewalRequired: false });
  const mock = t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === identity + "/v1/browser/sessions/current" && init.method === "GET") return json(state());
    if (url === identity + "/v1/browser/sessions/phone-verification") {
      installed = first;
      assert.equal(init.credentials, "include");
      return json(state());
    }
    if (url === identity + "/v1/browser/sessions/owner-grant") {
      assert.equal(init.headers["X-Session-Context"], "customer:" + actorId + ":" + installed);
      return json({ grant, expiresAt: new Date(Date.now() + 15_000).toISOString() });
    }
    assert.equal(url, owner + "/v1/carts");
    assert.equal(init.credentials, "omit");
    assert.equal(init.headers.Authorization, "Bearer " + grant);
    directoryReads++;
    if (shorterExpiry) principal = { ...principal, sessionExpiresAt: shorterExpiry };
    if (replaceOnRead) installed = other;
    if (revokeOnRead) installed = null;
    if (failRead) return json({ error: "OWNER_UNAVAILABLE" }, 503);
    return json(page);
  });
  assert.equal((await verifyCustomerCode("a".repeat(48), "123456", signal())).familyId, first);
  assert.equal((await readVerifiedCartDirectory(signal(), undefined, actorId, first)).familyId, first);
  shorterExpiry = new Date(Date.now() + 60_000).toISOString();
  assert.equal((await readVerifiedCartDirectory(signal(), undefined, actorId, first)).expiresAt, Date.parse(shorterExpiry));
  failRead = true;
  await assert.rejects(readVerifiedCartDirectory(signal(), undefined, actorId, first), { code: "OWNER_UNAVAILABLE" });
  revokeOnRead = true;
  await assert.rejects(readVerifiedCartDirectory(signal(), undefined, actorId, first), { code: "UNAUTHORIZED" });
  installed = first;
  failRead = false;
  revokeOnRead = false;
  replaceOnRead = true;
  await assert.rejects(readVerifiedCartDirectory(signal(), undefined, actorId, first), { code: "UNAUTHORIZED" });
  await assert.rejects(verifyCartDirectorySession(signal(), actorId, first), { status: 401 });
  await assert.rejects(signOutCustomer(signal(), actorId, first), { status: 409 });
  assert.equal(directoryReads, 5);
  assert.ok(mock.mock.calls.every(call => !String(call.arguments[0]).startsWith("/api/")));
});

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
    new Response("{}", { headers: { "Cache-Control": "no-store", "Content-Type": "application/json", "Content-Length": "65537" } }),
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
      return GET(request(url.slice(path.length), { ...init.headers, Cookie: customerCookieName(cookieOwner()) + "=" + token + "|" + encodeURIComponent(cookieOwner()) + "|" + encodeURIComponent(unicode) }));
    }
    return original(url, init);
  });
  const result = await readVerifiedCartDirectory(signal(), undefined, unicode);
  assert.deepEqual(result.value, { ...page, actorId: unicode });
  assert.equal(f.calls.length, 1);
});

test("directory never derives sign-out from a commerce denial while Identity remains current", async t => {
  const f = await owners(t);
  f.setStatus(401);
  f.setValue({error: "UNAUTHORIZED_OR_OWNER_UNAVAILABLE"});
  const reply = await GET(request());
  assert.equal(reply.status, 503);
  assert.deepEqual(await reply.json(), {error: "OWNER_UNAVAILABLE"});
  f.setStatus(403);
  assert.equal((await GET(request())).status, 503);
  f.revokeAfter();
  assert.equal((await GET(request())).status, 401);
});

test("browser refuses malformed or contradictory denial without manufacturing signed-out", async t => {
  const state = browserSession(t);
  let reply;
  let revokeAfter = false;
  t.mock.method(globalThis, "fetch", async url => {
    if (url === "/api/customer-auth") return state.state();
    if (revokeAfter) state.setSession(null);
    return reply;
  });
  for (const bad of [
    new Response("unauthorized", {status: 401}),
    json({error: "FORBIDDEN"}, 401),
    json({error: "UNAUTHORIZED", extra: true}, 401),
    json({error: "UNAUTHORIZED"}, 401),
    json({error: "FORBIDDEN"}, 403),
    new Response(JSON.stringify({error:"UNAUTHORIZED"}), {status:401,headers:{"Content-Type":"application/json","Cache-Control":"public"}}),
  ]) {
    reply = bad;
    await assert.rejects(readVerifiedCartDirectory(signal()), {code:"OWNER_UNAVAILABLE"});
  }
  reply = json({error:"UNAUTHORIZED"}, 401);
  revokeAfter = true;
  await assert.rejects(readVerifiedCartDirectory(signal()), {code:"UNAUTHORIZED"});
});

test("directory shared admission distinguishes exact owner denial, stale proof and unavailable transport", async () => {
  let state = {enabled:true, session:session()};
  let failure;
  let result = {value:page, expiresAt:Date.parse(state.session.sessionExpiresAt)};
  const transport = createCartDirectoryTransport(async () => {
    if(failure) throw failure;
    return state;
  }, async () => result);
  for (const [status, code, expected] of [
    [401,"UNAUTHORIZED","UNAUTHORIZED"], [403,"FORBIDDEN","UNAUTHORIZED"],
    [401,"OTHER","OWNER_UNAVAILABLE"], [403,"OTHER","OWNER_UNAVAILABLE"],
    [503,"OWNER_UNAVAILABLE","OWNER_UNAVAILABLE"],
  ]) {
    failure = new IdentityClientError(status,code);
    await assert.rejects(transport.verifyCartDirectorySession(signal()), {code:expected});
  }
  failure = null;
  state = {enabled:true,session:{...session(),role:"merchant"}};
  await assert.rejects(transport.verifyCartDirectorySession(signal()), {code:"UNAUTHORIZED"});
  state = {enabled:true,session:{...session(),sessionExpiresAt:"invalid"}};
  await assert.rejects(transport.verifyCartDirectorySession(signal()), {code:"UNAUTHORIZED"});
  state = {enabled:true,session:session()};
  for (const [bad, code] of [
    [{value:{...page,actorId:"another"},expiresAt:Date.now()+10000},"OWNER_UNAVAILABLE"],
    [{value:page,expiresAt:NaN},"OWNER_UNAVAILABLE"],
    [{value:page,expiresAt:Infinity},"OWNER_UNAVAILABLE"],
    [{value:page,expiresAt:Date.now()-1},"UNAUTHORIZED"],
  ]) {
    result=bad;
    await assert.rejects(transport.readVerifiedCartDirectory(signal()), {code});
  }
  const stopped = new AbortController();
  stopped.abort();
  await assert.rejects(transport.readVerifiedCartDirectory(stopped.signal), {name:"AbortError"});
});

test("native directory binding reuses actual SDK HTTP and preserves Identity readback for DSH failures", async t => {
  const f = await owners(t);
  const original = globalThis.fetch;
  const nativeOrigin = "http://10.0.2.2:3202";
  t.mock.method(globalThis, "fetch", async (url, init) =>
    original(typeof url === "string" && url.startsWith(nativeOrigin) ? f.owner + url.slice(nativeOrigin.length) : url, init));
  let mode = "ready";
  let readbacks = 0;
  const binding = {
    platform:"android",physicalDevice:false,development:true,identity:"http://10.0.2.2:3201",owner:nativeOrigin,
    readAdmission:async current => ({enabled:true,session:await readVerifiedIdentitySession(f.identity,token,current)}),
    withRead:async (current, read, expected) => {
      if(mode === "unavailable") return {kind:"unavailable"};
      const before = await readVerifiedIdentitySession(f.identity,token,current);
      assert.equal(before.actorId,expected);
      let outcome;
      try { outcome = {value:await read(token)}; }
      catch(error) { outcome = {error}; }
      const after = await readVerifiedIdentitySession(f.identity,token,current);
      readbacks++;
      if(mode === "signed-out") return {kind:"signed-out"};
      if("error" in outcome) throw outcome.error;
      assert.equal(after.actorId,outcome.value.actorId);
      return {kind:"ready", value:outcome.value, expiresAt:Date.parse(after.sessionExpiresAt)};
    },
  };
  const transport = createNativeCartDirectoryTransport(binding);
  assert.equal(transport.cartDirectoryConfigured, true);
  assert.deepEqual((await transport.readVerifiedCartDirectory(signal(),"store-a",actorId)).value,page);
  f.setStatus(401);
  f.setValue({error:"UNAUTHORIZED_OR_OWNER_UNAVAILABLE"});
  await assert.rejects(transport.readVerifiedCartDirectory(signal()),{code:"OWNER_UNAVAILABLE"});
  assert.equal(readbacks,2);
  mode="signed-out";
  await assert.rejects(transport.readVerifiedCartDirectory(signal()),{code:"UNAUTHORIZED"});
  mode="unavailable";
  await assert.rejects(transport.readVerifiedCartDirectory(signal()),{code:"OWNER_UNAVAILABLE"});
  for(const override of [
    {platform:"ios"}, {physicalDevice:true}, {development:false}, {identity:undefined}, {owner:undefined},
    {identity:"http://localhost:3201"}, {owner:"https://10.0.2.2:3202"},
    {owner:"http://10.0.2.2:3201"}, {owner:"http://10.0.2.2:99999"},
  ]) {
    const restricted = createNativeCartDirectoryTransport({...binding,...override});
    assert.equal(restricted.cartDirectoryConfigured, false);
    await assert.rejects(restricted.readVerifiedCartDirectory(signal()),{code:"OWNER_UNAVAILABLE"});
  }
  assert.equal(f.calls.length,3);
});

test("directory route rejects malformed isolated configuration and body framing before traffic", async t => {
  const f = await owners(t);
  for(const config of [undefined,"http://127.0.0.1:80","https://127.0.0.1:3202","http://127.0.0.1:99999","http://127.0.0.1:18101",f.identity]){
    if(config === undefined) delete process.env.BTHWANI_ISOLATED_DSH_ORIGIN;
    else process.env.BTHWANI_ISOLATED_DSH_ORIGIN=config;
    assert.equal((await GET(request())).status,503);
  }
  process.env.BTHWANI_ISOLATED_DSH_ORIGIN=f.owner;
  for(const headers of [{"Content-Length":"1"},{"Transfer-Encoding":"chunked"}]){
    assert.equal((await GET(request("",headers))).status,400);
  }
  assert.equal(f.identityCalls.length,0);
  assert.equal(f.calls.length,0);
  delete process.env.BTHWANI_ISOLATED_TEST_MODE;
  assert.equal((await GET(request())).status,503);
  process.env.BTHWANI_ISOLATED_TEST_MODE="true";
  const cancelled=new AbortController();
  cancelled.abort();
  assert.equal((await GET(new Request(request(),{signal:cancelled.signal}))).status,503);
});

test("directory route rechecks Identity after every failed commerce result", async t => {
  const f = await owners(t);
  for (const [status, value] of [[503, {error:"OWNER_UNAVAILABLE"}], [200, {...page, actorId:"foreign"}]]) {
    f.setStatus(status);
    f.setValue(value);
    const count = f.identityCalls.length;
    assert.equal((await GET(request())).status,503);
    assert.equal(f.identityCalls.length,count+2);
  }
  f.setStatus(503);
  f.revokeAfter();
  assert.equal((await GET(request())).status,401);
});

test("browser rechecks Identity after malformed, unavailable and disconnected owner reads", async t => {
  const state = browserSession(t);
  let response;
  let admissions = 0;
  let revoked = false;
  t.mock.method(globalThis,"fetch",async url => {
    if(url === "/api/customer-auth") {
      admissions++;
      return state.state();
    }
    if(revoked) state.setSession(null);
    if(response instanceof Error) throw response;
    return response;
  });
  for(const failure of [json({error:"OWNER_UNAVAILABLE"},503),json({...page,actorId:"foreign"}),new Response("bad"),new TypeError("disconnected")]) {
    response = failure;
    const count = admissions;
    await assert.rejects(readVerifiedCartDirectory(signal()),{code:"OWNER_UNAVAILABLE"});
    assert.equal(admissions,count+2);
  }
  response = json({error:"OWNER_UNAVAILABLE"},503);
  revoked = true;
  await assert.rejects(readVerifiedCartDirectory(signal()),{code:"UNAUTHORIZED"});
});

test("directory rejects an Identity outage and a changed principal on owner readback", async t => {
  const f = await owners(t);
  f.setIdentityStatus(503);
  assert.equal((await GET(request())).status, 503);
  assert.equal(f.calls.length, 0);
  f.setIdentityStatus(200);
  f.switchAfter("different-customer");
  const reply = await GET(request());
  assert.equal(reply.status, 401);
  assert.deepEqual(await reply.json(), { error: "UNAUTHORIZED" });
  assert.equal(f.calls.length, 1);
});

test("browser reads a full bounded directory without widening its row domain", async t => {
  const state = browserSession(t);
  const carts = Array.from({ length: 20 }, (_, i) => ({
    ...cart, storeId: "a".repeat(62) + String(i).padStart(2, "0"),
    storeName: "\u{1f600}".repeat(120), version: Number.MAX_SAFE_INTEGER, lineCount: 20,
  }));
  const full = { actorId, carts, nextCursor: carts.at(-1).storeId };
  const raw = JSON.stringify(full).replaceAll("\u{1f600}", "\\ud83d\\ude00")
    .replaceAll(/"a{62}\d{2}"/g, text => text.replaceAll("a", "\\u0061"));
  assert.ok(Buffer.byteLength(raw) > 32768);
  let body = raw;
  t.mock.method(globalThis, "fetch", async url => url === "/api/customer-auth" ? state.state() : new Response(body, {
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  }));
  assert.deepEqual((await readVerifiedCartDirectory(signal(), undefined, actorId)).value, full);
  body = raw.padEnd(65536, " ");
  assert.deepEqual((await readVerifiedCartDirectory(signal(), undefined, actorId)).value, full);
  body += " ";
  await assert.rejects(readVerifiedCartDirectory(signal(), undefined, actorId), { code: "OWNER_UNAVAILABLE" });
  body = JSON.stringify({ ...full, carts: [...carts, { ...carts.at(-1), storeId: "z" }] });
  await assert.rejects(readVerifiedCartDirectory(signal(), undefined, actorId), { code: "OWNER_UNAVAILABLE" });
});

test("browser does not read owner headers received at the elapsed cart deadline", async t => {
  const state = browserSession(t);
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  let admissions = 0;
  let cancelled = false;
  const reply = new Response(new ReadableStream({ pull(controller) { controller.close(); }, cancel() { cancelled = true; } }, { highWaterMark: 0 }), {
    headers: { "Cache-Control": "no-store", "Content-Type": "application/json" },
  });
  const getReader = t.mock.method(ReadableStream.prototype, "getReader");
  t.mock.method(globalThis, "fetch", async url => {
    if (url === "/api/customer-auth") {
      admissions++;
      return state.state();
    }
    elapsed = 12000;
    return reply;
  });
  await assert.rejects(readVerifiedCartDirectory(signal()), { code: "OWNER_UNAVAILABLE" });
  assert.ok(!getReader.mock.calls.some(call => call.this === reply.body));
  assert.equal(cancelled, true);
  assert.equal(admissions, 1);
});

test("browser discards a verified cart page when same-actor readback outlives its budget", async t => {
  const state = browserSession(t);
  let elapsed = 0;
  let admissions = 0;
  let late = true;
  t.mock.method(performance, "now", () => elapsed);
  t.mock.method(globalThis, "fetch", async url => {
    if (url !== "/api/customer-auth") return json(page);
    if (++admissions === 2 && late) elapsed = 12001;
    return state.state();
  });
  await assert.rejects(readVerifiedCartDirectory(signal()), { code: "OWNER_UNAVAILABLE" });
  late = false;
  elapsed = 0;
  assert.deepEqual((await readVerifiedCartDirectory(signal())).value, page);
});


for (const [stage, advance, ownerReads, identityReads] of [
  ["initial Identity", f => [f.identity, 1], 0, 1],
  ["DSH", f => [f.owner, 1], 1, 1],
  ["Identity readback", f => [f.identity, 2], 1, 2],
]) {
  test(`directory route rejects elapsed ${stage} without starting a later stage`, async t => {
    const f = await owners(t);
    const [endpoint, hit] = advance(f);
    let elapsed = 0;
    let matches = 0;
    t.mock.method(performance, "now", () => elapsed);
    const fetchOwner = globalThis.fetch;
    t.mock.method(globalThis, "fetch", async (url, init) => {
      const reply = await fetchOwner(url, init);
      if (new URL(url).origin === endpoint && ++matches === hit) elapsed = 10000;
      return reply;
    });
    const reply = await GET(request());
    assert.deepEqual([reply.status, f.calls.length, f.identityCalls.length], [503, ownerReads, identityReads]);
    assert.deepEqual(await reply.json(), { error: "OWNER_UNAVAILABLE" });
  });
}


test("directory session poll rejects a reply at the five-second visibility deadline", async t => {
  const state = browserSession(t);
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  let late = true;
  t.mock.method(globalThis, "fetch", async url => {
    assert.equal(url, "/api/customer-auth");
    if (late) elapsed = 5000;
    return state.state();
  });
  await assert.rejects(verifyCartDirectorySession(new AbortController().signal, actorId), { code: "OWNER_UNAVAILABLE" });
  late = false;
  elapsed = 0;
  assert.equal((await verifyCartDirectorySession(new AbortController().signal, actorId)).actorId, actorId);
});

test("directory session poll settles a stalled Identity response at five seconds", async t => {
  const state = browserSession(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let release;
  t.mock.method(globalThis, "fetch", async () => new Promise(resolve => { release = resolve; }));
  const caller = new AbortController();
  const verification = verifyCartDirectorySession(caller.signal, actorId);
  const rejected = assert.rejects(verification, { code: "OWNER_UNAVAILABLE" });
  t.mock.timers.tick(5000);
  // Release after ticking even on the old implementation; the test fails promptly
  // if the expired poll still admits this successful response.
  release(state.state());
  await rejected;
  assert.equal(caller.signal.aborted, false);
});


test("directory follow-up and visibility poll never renew a replacement browser family", async t => {
  browserSession(t);
  const original = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://customer.bthwani.localhost:8081" } });
  t.after(() => { if (original) Object.defineProperty(globalThis, "location", original); else delete globalThis.location; });
  const first = "12345678-1234-4234-8234-123456789abc";
  const replacement = "12345678-1234-4234-8234-123456789abd";
  const identity = "http://identity.bthwani.localhost:3211";
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push([url, init.method]);
    return json({ enabled: true, session: session(), familyId: replacement, renewalRequired: init.method === "GET" });
  });
  await assert.rejects(readVerifiedCartDirectory(signal(), undefined, actorId, first), { code: "UNAUTHORIZED" });
  await assert.rejects(verifyCartDirectorySession(signal(), actorId, first), { code: "UNAUTHORIZED" });
  await assert.rejects(readVerifiedCartDirectory(signal(), undefined, actorId), { code: "UNAUTHORIZED" });
  assert.deepEqual(calls, Array.from({length: 2}, () => [identity + "/v1/browser/sessions/current", "GET"]));
});
