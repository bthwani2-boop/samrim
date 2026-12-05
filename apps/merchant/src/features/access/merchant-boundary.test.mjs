import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { isIsolatedDshOrigin, dshOperations as ops, readMerchantDSHStanding } from "@bthwani/dsh";
import { identityOperations as ids, isolatedIdentityCredentialKey, isolatedIdentityStorageOrigin, revokePersistentIdentitySession, verifyMerchantAdmission } from "@bthwani/identity";
import { DELETE, GET, PATCH, POST } from "../../../app/api/admission+api.ts";
import { createMerchantNativeSession } from "./merchant-native-session.ts";
import { readBrowserMerchantPublicLink, readBrowserStanding, requestBrowserAdmissionCode } from "./merchant-owner-web.ts";

const browser = "http://localhost:18102";
const token = n => Buffer.alloc(32, n).toString("base64url");
const [customer, access, refresh, nextAccess, nextRefresh] = [1, 2, 3, 4, 5].map(token);
const actor = "fixture-merchant-a";
const other = "fixture-merchant-b";
const ticket = "a".repeat(48);
const signal = () => new AbortController().signal;
const expiry = n => new Date(Date.now() + n * 1000).toISOString();
const session = (role = "merchant", actorId = actor, seconds = 600) => ({ role, actorId, sessionExpiresAt: expiry(seconds) });
const cookie = (origin, key, actorId = actor) => key + "|" + encodeURIComponent(origin) + "|" + encodeURIComponent(actorId);
const name = () => isolatedIdentityCredentialKey(process.env.BTHWANI_ISOLATED_IDENTITY_ORIGIN, "bthwani_merchant_admission");
const pair = (origin, a = access, r = refresh) => name() + "=" + cookie(origin, a) + "; " + name() + ".refresh=" + cookie(origin, r);
const key = "bthwani.merchant.synthetic-admission.v1";
const request = (method = "GET", query = "", data, saved, context, overrides = {}) => new Request(
  browser + "/api/admission" + (query ? "?" + query : ""), {
    method, headers: { Host: new URL(browser).host, "Sec-Fetch-Site": "same-origin",
      ...(method === "GET" ? {} : { Origin: browser }),
      ...(data === undefined ? {} : { "Content-Type": "application/json" }),
      ...(saved === undefined ? {} : { Cookie: saved }),
      ...(context === undefined ? {} : { "X-Merchant-Context": context }), ...overrides },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  });
const storage = (entries = []) => {
  const values = new Map(entries);
  return { values, get: async k => values.get(k) ?? null, put: async (k, v) => { values.set(k, v); }, remove: async k => { values.delete(k); } };
};

async function listen(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  return "http://127.0.0.1:" + server.address().port;
}
async function fixture(t, activeActor = actor) {
  const calls = [], commerce = [];
  let availabilityReceipt, catalogDraftReply, onPeer, onVerified, onCustomerRevoke;
  let live = access, family = refresh, customerLive = false, verified = session("merchant", activeActor);
  let familyActor = activeActor, familyRole = "merchant";
  let admission = "fresh", rotatedActor = actor, denyCommerce = false, revokeAfter = false, revokeFailure = false;
  let sourceRole = "customer", admittedActor = actor, customerRevoke = 204, accessRevoke = 204, issuedMerchantSeconds;
  function json(res, status, value) {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(value));
  }
  function empty(res) { res.writeHead(204, { "Cache-Control": "no-store" }); res.end(); }
  const origin = await listen(t, async (req, res) => {
    for await (const _ of req) { /* drain the actual request */ }
    const bearer = req.headers.authorization?.slice(7);
    calls.push({ path: req.url, method: req.method, bearer });
    const denied = () => { res.setHeader("WWW-Authenticate", 'Bearer realm="identity"'); return json(res, 401, { error: "UNAUTHORIZED" }); };
    switch (req.url) {
      case ids.issueCustomerPhoneChallenge.path: return json(res, 201, { ticket });
      case ids.verifyCustomerPhoneChallenge.path:
        customerLive = true;
        return json(res, 200, { accessToken: customer, sessionExpiresAt: expiry(600) });
      case ids.getVerifiedIdentitySession.path:
        if (bearer === customer && customerLive) {
          if (req.method === "GET") return json(res, 200, session(sourceRole));
          onCustomerRevoke?.();
          if (customerRevoke === 503) return json(res, 503, { error: "OWNER_UNAVAILABLE" });
          if (customerRevoke === 401) { customerLive = false; return denied(); }
          customerLive = false; return empty(res);
        }
        if (bearer !== live || !live) return denied();
        if (req.method === "GET") { onVerified?.(); return json(res, 200, verified); }
        if (accessRevoke === 503) return json(res, 503, { error: "OWNER_UNAVAILABLE" });
        live = null; return empty(res);
      case ids.admitVerifiedCurrentCustomerAsMerchant.path:
        if (bearer !== customer || !customerLive) return denied();
        if (admission === "unknown") return json(res, 503, { error: "OWNER_UNAVAILABLE" });
        if (admission === "existing") return json(res, 409, { error: "ALREADY_PROVISIONED" });
        live = access; verified = session("merchant", admittedActor); return json(res, 201, { accessToken: live, sessionExpiresAt: issuedMerchantSeconds === undefined ? verified.sessionExpiresAt : expiry(issuedMerchantSeconds) });
      case ids.resumeVerifiedCurrentCustomerMerchantSession.path:
        if (bearer !== customer || !customerLive) return denied();
        live = access; verified = session("merchant", admittedActor); return json(res, 200, { accessToken: live, sessionExpiresAt: issuedMerchantSeconds === undefined ? verified.sessionExpiresAt : expiry(issuedMerchantSeconds) });
      case ids.establishPersistentIdentitySession.path:
        if (bearer !== live) return denied();
        family = refresh; return json(res, 201, { refreshToken: family, refreshExpiresAt: expiry(3600) });
      case ids.rotatePersistentIdentitySession.path: {
        if (bearer !== family || !family) return denied();
        const expected = req.headers["x-session-context"];
        if (expected && expected !== familyRole + ":" + encodeURIComponent(familyActor)) return json(res, 409, { error: "SESSION_CONTEXT_CHANGED" });
        if (req.method === "DELETE") {
          if (revokeFailure) return json(res, 503, { error: "OWNER_UNAVAILABLE" });
          family = null; live = null; return empty(res);
        }
        live = nextAccess; family = nextRefresh; verified = session("merchant", rotatedActor);
        return json(res, 200, { accessToken: live, refreshToken: family, sessionExpiresAt: verified.sessionExpiresAt, refreshExpiresAt: expiry(3600) });
      }
      default: return json(res, 404, { error: "NOT_FOUND" });
    }
  });
  const dsh = await listen(t, async (req, res) => {
    for await (const _ of req) { /* drain the actual request */ }
    commerce.push({ path: req.url, method: req.method, bearer: req.headers.authorization?.slice(7) });
    onPeer?.();
    if (revokeAfter) live = null;
    if (denyCommerce) return json(res, 403, { code: "STORE_OPERATION_FORBIDDEN" });
    if (req.url === ops.updateStoreOperationalAvailability.path.replace("{storeID}", "store-a") && req.method === "PATCH" && availabilityReceipt) return json(res, 200, availabilityReceipt);
    if (req.url === ops.listCurrentMerchantStores.path) return json(res, 200, { actorId: activeActor, stores: [] });
    if (req.url === "/v1/public/stores/store-a") {
      return json(res, 200, { id: "store-a", name: "Store", cityId: "sanaa", verticalId: "grocery", orderabilityStatus: "CLOSED_BY_SCHEDULE", orderingAvailable: false });
    }
    if (req.url === "/v1/public/stores/store-a/offers/offer-a") {
      return json(res, 200, { id: "offer-a", storeId: "store-a", variantId: "variant-a", name: "Product", priceYer: 100, available: true });
    }
    if (req.url === "/v1/stores/store-a/profile") {
      return json(res, 200, { actorId: activeActor, storeId: "store-a", name: "Store", description: "", version: 1, published: true });
    }
    if (req.url.split("?")[0] === ops.listCurrentMerchantStoreCatalog.path.replace("{storeID}", "store-a")) {
      if (req.method === "POST" && catalogDraftReply) return json(res, catalogDraftReply.status, catalogDraftReply.body);
      return json(res, 200, { actorId: actor, storeId: "store-a", items: [] });
    }
    return json(res, 404, { code: "NOT_FOUND" });
  });
  const config = { BTHWANI_ISOLATED_TEST_MODE: "true", BTHWANI_ISOLATED_MERCHANT_WEB_ORIGIN: browser,
    BTHWANI_ISOLATED_IDENTITY_ORIGIN: origin, EXPO_PUBLIC_BTHWANI_ISOLATED_IDENTITY_ORIGIN: origin, EXPO_PUBLIC_BTHWANI_ISOLATED_DSH_ORIGIN: dsh, BTHWANI_ISOLATED_WLT_ORIGIN: "" };
  const old = Object.fromEntries(Object.keys(config).map(k => [k, process.env[k]]));
  Object.assign(process.env, config);
  t.after(() => { for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  return { origin, dsh, calls, commerce, onPeer: fn => { onPeer = fn; }, onVerified: fn => { onVerified = fn; }, onCustomerRevoke: fn => { onCustomerRevoke = fn; }, issuedMerchantSeconds: value => { issuedMerchantSeconds = value; }, availabilityReceipt: value => { availabilityReceipt = value; }, catalogDraftReply: value => { catalogDraftReply = value; }, admission: v => { admission = v; },
    sourceRole: v => { sourceRole = v; }, admittedActor: v => { admittedActor = v; }, customerRevoke: v => { customerRevoke = v; }, accessRevoke: v => { accessRevoke = v; },
    short: () => { verified = session("merchant", actor, 60); }, rotateActor: v => { rotatedActor = v; },
    denyCommerce: () => { denyCommerce = true; }, revokeAfter: () => { revokeAfter = true; },
    revokeFailure: v => { revokeFailure = v; }, familyContext: (id, role) => { familyActor = id; familyRole = role; }, live: () => live, family: () => family };
}

test("role exchange never retries ambiguous first admission as reentry", async t => {
  const f = await fixture(t);
  f.admission("unknown");
  await assert.rejects(verifyMerchantAdmission(f.origin, ticket, "123456", signal()), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(f.calls.filter(c => c.path === ids.admitVerifiedCurrentCustomerAsMerchant.path).length, 1);
  assert.equal(f.calls.filter(c => c.path === ids.resumeVerifiedCurrentCustomerMerchantSession.path).length, 0);
  assert.equal(f.calls.filter(c => c.method === "DELETE" && c.bearer === customer).length, 1);
  f.admission("existing");
  assert.equal((await verifyMerchantAdmission(f.origin, ticket, "123456", signal())).session.actorId, actor);
  assert.equal(f.calls.filter(c => c.path === ids.resumeVerifiedCurrentCustomerMerchantSession.path).length, 1);
});

test("agreement consent passes only the bound decision and preserves uncertainty after session loss", async t => {
  const f = await fixture(t);
  const decision = { version: 4, proposalOperationId: "proposal-04", operationId: "decision-04", decision: "ACCEPTED", reason: "الشروط واضحة" };
  const calls = [];
  let outcome = "receipt";
  process.env.BTHWANI_ISOLATED_WLT_ORIGIN = await listen(t, async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    calls.push({ path: req.url, method: req.method, bearer: req.headers.authorization, body: JSON.parse(raw) });
    if (outcome === "session-lost") {
      await fetch(f.origin + ids.getVerifiedIdentitySession.path, { method: "DELETE", headers: { Authorization: `Bearer ${access}` } });
    }
    const receipt = { storeId: outcome === "foreign" ? "other-store" : "store-a", version: 4, proposalOperationId: "proposal-04", operationId: "decision-04", state: "RECORDED" };
    res.writeHead(outcome === "conflict" ? 409 : 200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(outcome === "conflict" ? { error: "DECISION_CONFLICT" } : receipt));
  });
  const post = (body = decision, context = actor, selector = "agreement=store-a") =>
    POST(request("POST", selector, body, pair(f.origin), context));
  assert.equal((await post(decision, other)).status, 403);
  assert.equal((await post({ ...decision, actorId: actor })).status, 400);
  assert.equal((await post(decision, actor, "agreement=store-a&agreement=other-store")).status, 400);
  assert.equal(calls.length, 0);
  const accepted = await post();
  assert.equal(accepted.status, 200);
  assert.deepEqual(await accepted.json(), { actorId: actor, receipt: {
    storeId: "store-a", version: 4, proposalOperationId: "proposal-04", operationId: "decision-04", state: "RECORDED",
  } });
  assert.deepEqual(calls[0], { path: "/v1/merchants/stores/store-a/commercial-agreement/decisions", method: "POST", bearer: `Bearer ${access}`, body: decision });
  for (const [mode, status, code] of [["conflict", 409, "AGREEMENT_DECISION_CONFLICT"], ["foreign", 503, "OPERATION_RESULT_UNKNOWN"], ["session-lost", 503, "OPERATION_RESULT_UNKNOWN"]]) {
    outcome = mode;
    const response = await post();
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { code });
  }
  assert.equal(calls.length, 4);
  assert.ok(calls.every(call => call.body.operationId === decision.operationId));
});

test("installed recovery accepts Expo's empty DELETE stream and rejects bytes", async t => {
  const f = await fixture(t);
  const recovery = request("DELETE", "recovery=installed");
  const withStream = chunk => new Request(recovery, {
    body: new ReadableStream({
      start(controller) {
        if (chunk) controller.enqueue(chunk);
        controller.close();
      },
    }),
    duplex: "half",
  });
  assert.equal((await DELETE(withStream())).status, 204);
  assert.equal((await DELETE(withStream(new Uint8Array([1])))).status, 400);
  assert.deepEqual(f.calls, []);
});

test("retired storefront selector never dispatches to an owner", async t => {
  const f = await fixture(t);
  const saved = pair(f.origin);
  for (const query of ["storefront=store-a", "storefront=store-a&offer=offer-a&variant=variant-a", "storefront=store-a&offer=offer-a"]) {
    assert.equal((await GET(request("GET", query, undefined, saved, actor))).status, 400);
  }
  assert.deepEqual(f.commerce, []);
  assert.deepEqual(f.calls, []);
});

test("browser Store and Offer proof reads public DSH directly, then current private profile under one shared lock", async t => {
  const f = await fixture(t);
  const saved = pair(f.origin);
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  let locks = 0, held = false;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: {
    locks: { request: async (name, options, run) => {
      assert.equal(name, "bthwani.merchant.session");
      assert.equal(options.mode, "shared");
      assert.equal(held, false);
      options.signal.throwIfAborted();
      locks++;
      held = true;
      try { return await run(); } finally { held = false; }
    } },
  } });
  t.after(() => { if (descriptor) Object.defineProperty(globalThis, "navigator", descriptor); else Reflect.deleteProperty(globalThis, "navigator"); });
  const originalFetch = globalThis.fetch;
  let protectedReads = 0;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === "/api/admission?profile=store-a") {
      assert.equal(held, true);
      assert.equal(init.method, "GET");
      assert.equal(init.credentials, "same-origin");
      const context = new Headers(init.headers).get("X-Merchant-Context");
      protectedReads++;
      return GET(request("GET", "profile=store-a", undefined, saved, context));
    }
    if (typeof url === "string" && url.startsWith(f.dsh + "/v1/public/")) {
      assert.equal(held, true);
      assert.equal(init.credentials, "omit");
      assert.equal(init.redirect, "error");
      assert.equal(new Headers(init.headers).has("Authorization"), false);
      assert.equal(new Headers(init.headers).has("Cookie"), false);
    }
    return originalFetch(url, init);
  });
  const scope = { actorId: actor, storeId: "store-a", dshOrigin: f.dsh, customerOrigin: "https://customer.example" };
  const offer = { id: "offer-a", variantId: "variant-a" };
  await assert.rejects(readBrowserMerchantPublicLink({ ...scope, dshOrigin: f.origin }, signal()), { code: "OWNER_UNAVAILABLE" });
  assert.equal(locks, 0);
  assert.equal(f.commerce.length, 0);
  assert.equal(await readBrowserMerchantPublicLink(scope, signal()), scope.customerOrigin + "/storefront/store-a");
  assert.equal(await readBrowserMerchantPublicLink({ ...scope, offer }, signal()), scope.customerOrigin + "/storefront/store-a?offer=offer-a");
  assert.deepEqual(f.commerce, [
    { path: "/v1/public/stores/store-a", method: "GET", bearer: undefined },
    { path: "/v1/stores/store-a/profile", method: "GET", bearer: access },
    { path: "/v1/public/stores/store-a/offers/offer-a", method: "GET", bearer: undefined },
    { path: "/v1/stores/store-a/profile", method: "GET", bearer: access },
  ]);
  assert.equal(locks, 2);
  assert.equal(protectedReads, 2);
  await assert.rejects(readBrowserMerchantPublicLink({ ...scope, offer: { ...offer, variantId: "foreign" } }, signal()));
  assert.equal(protectedReads, 2);
  await assert.rejects(readBrowserMerchantPublicLink({ ...scope, actorId: other, offer }, signal()), { code: "MERCHANT_CONTEXT_CHANGED" });
  assert.equal(protectedReads, 3);
  assert.equal(f.commerce.at(-1).path, "/v1/public/stores/store-a/offers/offer-a");
  f.onPeer(() => { if (f.commerce.at(-1).path === "/v1/stores/store-a/profile") f.revokeAfter(); });
  await assert.rejects(readBrowserMerchantPublicLink({ ...scope, offer }, signal()), { status: 401 });
  assert.equal(protectedReads, 4);
  assert.equal(held, false);
});

test("Merchant refuses unusable and aliased browser Identity endpoints before owner dispatch", async t => {
  const f = await fixture(t);
  for (const origin of ["http://localhost:0", "http://127.0.0.1:" + new URL(browser).port]) {
    process.env.BTHWANI_ISOLATED_IDENTITY_ORIGIN = origin;
    assert.deepEqual(await (await GET(request())).json(), { enabled: false, session: null, renewalRequired: false });
  }
  assert.equal(f.calls.length, 0);
});

test("browser boundary rejects foreign authority, unbound or ambiguous credentials without dispatch", async t => {
  const f = await fixture(t);
  const saved = pair(f.origin);
  process.env.BTHWANI_ISOLATED_TEST_MODE = "false";
  assert.deepEqual(await (await GET(request())).json(), { enabled: false, session: null, renewalRequired: false });
  process.env.BTHWANI_ISOLATED_TEST_MODE = "true";
  for (const h of [{ Host: "foreign.invalid" }, { "Sec-Fetch-Site": "same-site" }, { Origin: "http://localhost:18103" },
    { Authorization: "Bearer caller" }, { "X-Actor-Id": other }, { Forwarded: "host=foreign.invalid" }]) {
    assert.equal((await GET(request("GET", "", undefined, saved, undefined, h))).status, 403);
  }
  for (const c of [name() + "=" + access, saved + "; " + name() + "=" + cookie(f.origin, access),
    pair("http://127.0.0.1:18103"), name() + "=" + cookie(f.origin, access) + "; " + name() + ".refresh=" + cookie(f.origin, refresh, other)]) {
    const rejected = await GET(request("GET", "", undefined, c));
    assert.equal(rejected.status, 400);
    assert.deepEqual(await rejected.json(), { code: "SESSION_BINDING_UNVERIFIED" });
    assert.equal(rejected.headers.getSetCookie().length, 0);
    const recovery = await DELETE(request("DELETE", "recovery=installed", undefined, c));
    assert.equal(recovery.status, 400);
    assert.deepEqual(await recovery.json(), { code: "SESSION_BINDING_UNVERIFIED" });
    assert.equal(recovery.headers.getSetCookie().length, 0);
  }
  for (const q of ["catalog=store-a&catalog=store-b", "catalog=store-a&limit=51", "url=https://foreign.invalid"]) {
    assert.equal((await GET(request("GET", q, undefined, saved, actor))).status, 400);
  }
  assert.equal(f.calls.length, 0);
  assert.equal(f.commerce.length, 0);
});

test("browser login issues bound HttpOnly credentials and GET never rotates; logout revokes", async t => {
  const f = await fixture(t);
  const response = await POST(request("POST", "", { ticket, code: "123456" }));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).session.actorId, actor);
  const cookies = response.headers.getSetCookie();
  assert.equal(cookies.length, 2);
  assert.ok(cookies.every(c => c.includes("HttpOnly") && c.includes("SameSite=Strict") && c.includes("Path=/api/admission")));
  const saved = cookies.map(c => c.split(";")[0]).join("; ");
  f.short();
  assert.equal((await (await GET(request("GET", "", undefined, saved))).json()).renewalRequired, true);
  assert.equal(f.calls.filter(c => c.path === ids.rotatePersistentIdentitySession.path && c.method === "POST").length, 0);
  const renewed = await POST(request("POST", "", { refresh: true }, saved));
  assert.equal(renewed.status, 200);
  const fresh = renewed.headers.getSetCookie().map(c => c.split(";")[0]).join("; ");
  assert.equal(f.live(), nextAccess);
  f.revokeFailure(true);
  const failed = await DELETE(request("DELETE", "", undefined, fresh, actor));
  assert.equal(failed.status, 503);
  assert.equal(failed.headers.getSetCookie().length, 0);
  f.revokeFailure(false);
  const result = await DELETE(request("DELETE", "", undefined, fresh, actor));
  assert.equal(result.status, 204);
  assert.ok(result.headers.getSetCookie().every(c => c.includes("Max-Age=0")));
  assert.equal(f.live(), null);
  assert.equal(f.family(), null);
});

test("browser renewal cannot replace the actor bound to a refresh-only cookie", async t => {
  const f = await fixture(t);
  f.rotateActor(other);
  const response = await POST(request("POST", "", { refresh: true }, name() + ".refresh=" + cookie(f.origin, refresh)));
  assert.equal(response.status, 403);
  assert.equal(f.family(), null);
  assert.ok(response.headers.getSetCookie().every(c => c.includes("Max-Age=0")));
});

test("private browser reads require current actor before and after owner dispatch", async t => {
  const f = await fixture(t);
  const saved = pair(f.origin);
  assert.equal((await GET(request("GET", "stores=mine", undefined, saved, other))).status, 403);
  assert.equal(f.commerce.length, 0);
  const response = await GET(request("GET", "catalog=store-a&limit=20", undefined, saved, actor));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { catalog: { actorId: actor, storeId: "store-a", items: [] } });
  assert.equal(f.commerce[0].bearer, access);
  f.revokeAfter();
  const stale = await GET(request("GET", "stores=mine", undefined, saved, actor));
  assert.equal(stale.status, 401);
  assert.equal((await stale.json()).code, "UNAUTHORIZED");
});

test("native device binding preserves legacy credentials without sending them", async t => {
  const f = await fixture(t);
  const saved = storage([[key, access], [key + ".refresh.v1", refresh]]);
  const native = createMerchantNativeSession(saved, f.origin, f.dsh);
  await assert.rejects(native.read(signal()), { code: "SESSION_BINDING_UNVERIFIED" });
  await assert.rejects(native.signOut(signal(), null), { code: "SESSION_BINDING_UNVERIFIED" });
  assert.equal(saved.values.get(key), access);
  assert.equal(f.calls.length, 0);
  for (const origin of ["https://localhost:1234", "http://foreign.invalid:1234", "http://localhost", "http://localhost:1234/"]) {
    assert.equal(isolatedIdentityStorageOrigin(origin, "http"), null);
    assert.equal(isIsolatedDshOrigin(origin, "local"), false);
  }
});

test("native session rejects foreign actor and late private results after signout", async t => {
  const f = await fixture(t);
  const saved = storage();
  const native = createMerchantNativeSession(saved, f.origin, f.dsh);
  assert.equal((await native.verify(ticket, "123456", signal())).actorId, actor);
  assert.deepEqual(JSON.parse(saved.values.get(key + ".binding.v1")), { actorId: actor, origin: f.origin });
  await assert.rejects(native.withSession(signal(), () => assert.fail("foreign dispatch"), other), { code: "MERCHANT_CONTEXT_CHANGED" });
  assert.equal((await native.withSession(signal(), (a, o) => readMerchantDSHStanding(o, a, signal()), actor)).actorId, actor);
  let entered, resume;
  const started = new Promise(resolve => { entered = resolve; });
  const held = new Promise(resolve => { resume = resolve; });
  const inFlight = native.withSession(signal(), async () => { entered(); await held; return "late"; }, actor);
  await started;
  await native.signOut(signal(), actor);
  resume();
  await assert.rejects(inFlight, { code: "OWNER_RESPONSE_STALE" });
  assert.equal(saved.values.size, 0);
});

test("native failed refresh revocation stays quarantined and never switches actor", async t => {
  const f = await fixture(t);
  const saved = storage();
  const native = createMerchantNativeSession(saved, f.origin, f.dsh);
  await native.verify(ticket, "123456", signal());
  f.short(); f.rotateActor(other);
  await assert.rejects(native.read(signal()));
  assert.equal(saved.values.get(key + ".pending.v1"), "refreshing");
  assert.equal(saved.values.get(key), access);
  assert.equal((await native.read(signal())).session, null);
  assert.equal(saved.values.size, 0);
});

test("admission fails before role exchange for an aborted request or a wrong source role", async t => {
  const f = await fixture(t);
  const stopped = AbortSignal.abort();
  await assert.rejects(verifyMerchantAdmission(f.origin, ticket, "123456", stopped), { name: "AbortError" });
  assert.equal(f.calls.length, 0);
  f.sourceRole("merchant");
  await assert.rejects(verifyMerchantAdmission(f.origin, ticket, "123456", signal()), { code: "OWNER_RESPONSE_INVALID" });
  assert.equal(f.calls.filter(c => c.path === ids.admitVerifiedCurrentCustomerAsMerchant.path).length, 0);
  assert.equal(f.calls.filter(c => c.method === "DELETE" && c.bearer === customer).length, 1);
});

test("admission rejects another actor and revokes both undelivered credentials", async t => {
  const f = await fixture(t);
  f.admittedActor(other);
  await assert.rejects(verifyMerchantAdmission(f.origin, ticket, "123456", signal()), { code: "OWNER_RESPONSE_INVALID" });
  assert.deepEqual(f.calls.filter(c => c.method === "DELETE").map(c => c.bearer), [access, customer]);
  assert.equal(f.live(), null);
});

test("unknown temporary credential revocation rejects handoff without retry; definite denial is sufficient", async t => {
  const f = await fixture(t);
  f.customerRevoke(503);
  await assert.rejects(verifyMerchantAdmission(f.origin, ticket, "123456", signal()));
  assert.deepEqual(f.calls.filter(c => c.method === "DELETE").map(c => c.bearer), [customer, access]);
  assert.equal(f.live(), null);
  f.customerRevoke(401);
  const result = await verifyMerchantAdmission(f.origin, ticket, "123456", signal());
  assert.equal(result.session.actorId, actor);
  assert.equal(result.bearer, access);
});

test("role exchange cannot deliver an expired Merchant session after temporary Customer revocation", async t => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  const f = await fixture(t);
  f.onCustomerRevoke(() => t.mock.timers.setTime(now + 601_000));
  await assert.rejects(verifyMerchantAdmission(f.origin, ticket, "123456", signal()), { code: "OWNER_RESPONSE_INVALID" });
  assert.deepEqual(f.calls.filter(c => c.method === "DELETE").map(c => c.bearer), [customer, access]);
  assert.equal(f.live(), null);
});

test("role exchange never extends the issued session lifetime with a longer verified receipt", async t => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  const f = await fixture(t);
  f.issuedMerchantSeconds(120);
  const receipt = await verifyMerchantAdmission(f.origin, ticket, "123456", signal());
  assert.equal(Date.parse(receipt.session.sessionExpiresAt), now + 120_000);
});

test("role exchange compensates when the shorter issued lifetime expires before handoff", async t => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  const f = await fixture(t);
  f.issuedMerchantSeconds(120);
  f.onCustomerRevoke(() => t.mock.timers.setTime(now + 121_000));
  await assert.rejects(verifyMerchantAdmission(f.origin, ticket, "123456", signal()), { code: "OWNER_RESPONSE_INVALID" });
  assert.deepEqual(f.calls.filter(c => c.method === "DELETE").map(c => c.bearer), [customer, access]);
  assert.equal(f.live(), null);
});

test("browser phone challenge goes directly to Identity and the obsolete relay rejects it", async t => {
  const f = await fixture(t);
  const removed = await POST(request("POST", "", { phone: "+967770000001" }));
  assert.equal(removed.status, 400);
  assert.equal(removed.headers.getSetCookie().length, 0);
  assert.equal(f.calls.length, 0);
  const descriptors = ["location", "navigator"].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: browser } });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: {
    locks: { request: async (_name, options, run) => {
      assert.equal(options.mode, "exclusive");
      options.signal.throwIfAborted();
      return run();
    } },
  } });
  t.after(() => { for (const [key, descriptor] of descriptors) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
  } });
  let installed;
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === "/api/admission") {
      assert.equal(init.method, "GET");
      assert.equal(init.body, undefined);
      return GET(request("GET", "", undefined, installed));
    }
    if (url === f.origin + ids.issueCustomerPhoneChallenge.path) {
      assert.equal(init.credentials, "omit");
      assert.equal(new Headers(init.headers).has("Authorization"), false);
      assert.equal(new Headers(init.headers).has("Cookie"), false);
      assert.deepEqual(JSON.parse(init.body), { phone: "+967770000001" });
    }
    return originalFetch(url, init);
  });
  assert.equal(await requestBrowserAdmissionCode("+967770000001", signal()), ticket);
  assert.deepEqual(f.calls.map(c => [c.method, c.path]), [["POST", ids.issueCustomerPhoneChallenge.path]]);
  installed = pair(f.origin);
  await assert.rejects(requestBrowserAdmissionCode("+967770000001", signal()), { code: "SIGN_OUT_REQUIRED" });
  assert.equal(f.calls.filter(c => c.path === ids.issueCustomerPhoneChallenge.path).length, 1);
  process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_IDENTITY_ORIGIN = browser;
  await assert.rejects(requestBrowserAdmissionCode("+967770000001", signal()), { code: "OWNER_UNAVAILABLE" });
  assert.equal(f.calls.filter(c => c.path === ids.issueCustomerPhoneChallenge.path).length, 1);
});

test("failed compensation cannot turn a rejected admission into a delivered session or trigger a second admission", async t => {
  const f = await fixture(t);
  f.admittedActor(other);
  f.customerRevoke(503);
  f.accessRevoke(503);
  await assert.rejects(verifyMerchantAdmission(f.origin, ticket, "123456", signal()), { code: "OWNER_RESPONSE_INVALID" });
  assert.deepEqual(f.calls.filter(c => c.method === "DELETE").map(c => c.bearer), [access, customer]);
  assert.equal(f.calls.filter(c => c.path === ids.admitVerifiedCurrentCustomerAsMerchant.path).length, 1);
  assert.equal(f.calls.filter(c => c.path === ids.resumeVerifiedCurrentCustomerMerchantSession.path).length, 0);
});

test("native owner dispatch rejects absent or malformed expected actor before any owner call", async t => {
  const f = await fixture(t);
  const native = createMerchantNativeSession(storage(), f.origin, f.dsh);
  await native.verify(ticket, "123456", signal());
  const calls = f.calls.length;
  for (const invalid of [undefined, null, "", " ", false, 123, {}, "\u0634".repeat(65), "a\u0000b", "\u0085a", "a ", "\ud800"]) {
    let dispatched = false;
    await assert.rejects(native.withSession(signal(), async () => {
      dispatched = true;
      return "private";
    }, invalid), { code: "MERCHANT_CONTEXT_CHANGED" });
    assert.equal(dispatched, false);
  }
  assert.equal(f.calls.length, calls);
  assert.equal(f.commerce.length, 0);
});

test("native isolated boundary admits only configured origins and starts signed out", async t => {
  const f = await fixture(t);
  for (const origin of [undefined, "", "not-an-origin", "http://localhost:1234/path", "http://localhost:1234?x=1"]) {
    assert.equal(isolatedIdentityStorageOrigin(origin, "http"), null);
    assert.equal(isIsolatedDshOrigin(origin, "local"), false);
    const disabled = createMerchantNativeSession(storage(), origin, f.dsh);
    assert.deepEqual(await disabled.read(signal()), { enabled: false, session: null });
    await assert.rejects(disabled.requestCode("+967770000001", signal()), { code: "OWNER_UNAVAILABLE" });
    await assert.rejects(disabled.withSession(signal(), () => assert.fail("unconfigured dispatch"), actor), { code: "OWNER_UNAVAILABLE" });
  }
  const shared = createMerchantNativeSession(storage(), f.origin, f.origin);
  await assert.rejects(shared.withSession(signal(), () => assert.fail("same owner dispatch"), actor), { code: "OWNER_UNAVAILABLE" });
  const native = createMerchantNativeSession(storage(), f.origin, f.dsh);
  assert.deepEqual(await native.read(signal()), { enabled: true, session: null });
  await native.signOut(signal(), actor);
  await assert.rejects(native.withSession(signal(), () => assert.fail("signed-out dispatch"), actor), { code: "UNAUTHORIZED" });
  assert.equal(f.calls.length, 0);
  assert.equal(await native.requestCode("+967770000001", signal()), ticket);
  assert.deepEqual(f.calls.map(c => [c.method, c.path]), [["POST", ids.issueCustomerPhoneChallenge.path]]);
  await native.verify(ticket, "123456", signal());
  const count = f.calls.length;
  await assert.rejects(native.requestCode("+967770000001", signal()), { code: "SIGN_OUT_REQUIRED" });
  await assert.rejects(native.verify(ticket, "123456", signal()), { code: "SIGN_OUT_REQUIRED" });
  assert.equal(f.calls.length, count);
});

test("native storage rejects malformed, foreign and incomplete snapshots without modifying them", async t => {
  const f = await fixture(t);
  const binding = JSON.stringify({ origin: f.origin, actorId: actor });
  for (const [entries, code] of [
    [[[key + ".binding.v1", "{"], [key, access]], "SESSION_BINDING_UNVERIFIED"],
    [[[key + ".binding.v1", "null"]], "SESSION_BINDING_UNVERIFIED"],
    [[[key + ".binding.v1", JSON.stringify({ origin: f.dsh, actorId: actor })], [key, access]], "SESSION_BINDING_UNVERIFIED"],
    [[[key + ".binding.v1", JSON.stringify({ origin: f.origin, actorId: actor, extra: true })]], "SESSION_BINDING_UNVERIFIED"],
    [[[key + ".binding.v1", binding], [key, "invalid"], [key + ".refresh.v1", refresh]], "SESSION_BINDING_UNVERIFIED"],
    [[[key + ".binding.v1", binding], [key, access], [key + ".refresh.v1", "invalid"]], "SESSION_BINDING_UNVERIFIED"],
    [[[key + ".binding.v1", binding], [key, access]], "SIGN_OUT_REQUIRED"],
    [[[key + ".binding.v1", binding], [key + ".refresh.v1", refresh]], "SIGN_OUT_REQUIRED"],
    [[[key + ".pending.v1", "unrecognized"]], "SESSION_BINDING_UNVERIFIED"],
  ]) {
    const saved = storage(entries);
    const native = createMerchantNativeSession(saved, f.origin, f.dsh);
    await assert.rejects(native.read(signal()), { code });
    if (code === "SESSION_BINDING_UNVERIFIED") await assert.rejects(native.signOut(signal(), null), { code });
    assert.deepEqual([...saved.values], entries);
  }
  assert.equal(f.calls.length, 0);
});

test("native refresh rotates a single bound family across a restarted client", async t => {
  const f = await fixture(t);
  const saved = storage();
  const first = createMerchantNativeSession(saved, f.origin, f.dsh);
  await first.verify(ticket, "123456", signal());
  f.short();
  const second = createMerchantNativeSession(saved, f.origin, f.dsh);
  const reads = await Promise.all([second.read(signal()), second.read(signal())]);
  assert.ok(reads.every(x => x.enabled && x.session.actorId === actor));
  assert.equal(saved.values.get(key), nextAccess);
  assert.equal(saved.values.get(key + ".refresh.v1"), nextRefresh);
  assert.equal(saved.values.has(key + ".pending.v1"), false);
  assert.equal(f.calls.filter(c => c.method === "POST" && c.path === ids.rotatePersistentIdentitySession.path).length, 1);
  await second.withSession(signal(), (bearer, origin) => readMerchantDSHStanding(origin, bearer, signal()), actor);
  assert.equal(f.commerce.at(-1).bearer, nextAccess);
  await second.signOut(signal(), actor);
  assert.equal(f.live(), null);
  assert.equal(f.family(), null);
  assert.equal(saved.values.size, 0);
});

test("native failed sign-out retains quarantine until the original owner confirms revocation", async t => {
  const f = await fixture(t);
  const saved = storage();
  const native = createMerchantNativeSession(saved, f.origin, f.dsh);
  await native.verify(ticket, "123456", signal());
  f.revokeFailure(true);
  await assert.rejects(native.signOut(signal(), actor));
  assert.equal(saved.values.get(key + ".pending.v1"), "sign-out");
  await assert.rejects(native.withSession(signal(), () => assert.fail("quarantined dispatch"), actor));
  assert.equal(saved.values.get(key), access);
  assert.equal(f.commerce.length, 0);
  f.revokeFailure(false);
  assert.equal((await native.read(signal())).session, null);
  assert.equal(saved.values.size, 0);
  assert.equal(f.family(), null);
});

test("native handoff storage failure revokes issued family or retains the exact credentials in quarantine", async t => {
  const f = await fixture(t);
  for (const deny of [false, true]) {
    const saved = storage();
    const put = saved.put;
    let failed = false;
    saved.put = async (k, v) => {
      if (k === key && !failed) {
        failed = true;
        throw new Error("fixture storage unavailable");
      }
      return put(k, v);
    };
    f.revokeFailure(deny);
    const native = createMerchantNativeSession(saved, f.origin, f.dsh);
    await assert.rejects(native.verify(ticket, "123456", signal()), { message: "fixture storage unavailable" });
    assert.equal(failed, true);
    if (!deny) {
      assert.equal(saved.values.size, 0);
      assert.equal(f.family(), null);
    } else {
      assert.equal(saved.values.get(key + ".pending.v1"), "issuing");
      assert.equal(saved.values.get(key), access);
      assert.equal(saved.values.get(key + ".refresh.v1"), refresh);
      await assert.rejects(native.read(signal()));
      f.revokeFailure(false);
      assert.equal((await native.read(signal())).session, null);
      assert.equal(saved.values.size, 0);
      assert.equal(f.family(), null);
    }
  }
});

test("native unacknowledged release cannot expose a session", async t => {
  const f = await fixture(t);
  const saved = storage();
  const remove = saved.remove;
  let fail = true;
  saved.remove = async k => {
    if (k === key + ".pending.v1" && fail) {
      fail = false;
      throw new Error("fixture release failure");
    }
    return remove(k);
  };
  const native = createMerchantNativeSession(saved, f.origin, f.dsh);
  await assert.rejects(native.verify(ticket, "123456", signal()), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(saved.values.size, 0);
  assert.equal(f.family(), null);
});

test("native post-dispatch rejection never returns a private read or confirms an uncertain write", async t => {
  const f = await fixture(t);
  const saved = storage();
  const native = createMerchantNativeSession(saved, f.origin, f.dsh);
  await native.verify(ticket, "123456", signal());
  const abort = new AbortController();
  await assert.rejects(native.withSession(abort.signal, async () => {
    abort.abort();
    return "unconfirmed";
  }, actor, true), { code: "OPERATION_RESULT_UNKNOWN" });
  f.revokeAfter();
  await assert.rejects(native.withSession(signal(), (bearer, origin) =>
    readMerchantDSHStanding(origin, bearer, signal()), actor), { code: "OWNER_RESPONSE_STALE" });
  assert.equal(f.commerce.length, 1);
});

test("native confirmed owner revocation clears the original family and never dispatches commerce", async t => {
  const f = await fixture(t);
  const saved = storage();
  const native = createMerchantNativeSession(saved, f.origin, f.dsh);
  await native.verify(ticket, "123456", signal());
  await revokePersistentIdentitySession(f.origin, refresh, signal());
  assert.equal(f.live(), null);
  assert.equal(f.family(), null);
  assert.deepEqual(await native.read(signal()), { enabled: true, session: null });
  assert.equal(saved.values.size, 0);
  await assert.rejects(native.withSession(signal(), () => assert.fail("revoked dispatch"), actor), { code: "UNAUTHORIZED" });
  assert.equal(f.commerce.length, 0);
});

test("native cancellation before admission never contacts the owner or persists a pending command", async t => {
  const f = await fixture(t);
  const saved = storage();
  const native = createMerchantNativeSession(saved, f.origin, f.dsh);
  const stopped = AbortSignal.abort();
  await assert.rejects(native.read(stopped), { name: "AbortError" });
  await assert.rejects(native.requestCode("+967770000001", stopped), { name: "AbortError" });
  await assert.rejects(native.verify(ticket, "123456", stopped), { name: "AbortError" });
  await assert.rejects(native.withSession(stopped, () => assert.fail("aborted dispatch"), actor), { name: "AbortError" });
  assert.equal(saved.values.size, 0);
  assert.equal(f.calls.length, 0);
  assert.equal(f.commerce.length, 0);
});

test("native owner verification rejects a stored binding for a different actor before commerce", async t => {
  const f = await fixture(t);
  const saved = storage([[key, access], [key + ".refresh.v1", refresh],
    [key + ".binding.v1", JSON.stringify({ origin: f.origin, actorId: other })]]);
  const native = createMerchantNativeSession(saved, f.origin, f.dsh);
  await assert.rejects(native.withSession(signal(), () => assert.fail("foreign binding dispatch"), other), { code: "OWNER_RESPONSE_STALE" });
  assert.equal(f.commerce.length, 0);
  assert.equal(saved.values.get(key), access);
  assert.equal(f.live(), access);
});


test("Merchant Web context preserves the verified Unicode actor across cookies, native Headers and owner dispatch", async t => {
  const unicode = "تاجر😀%";
  const f = await fixture(t, unicode);
  const saved = name() + "=" + cookie(f.origin, access, unicode);
  const encoded = encodeURIComponent(unicode);
  for (const invalid of ["%", "%FF", "%66ixture-merchant-a", encoded.toLowerCase(), encoded + ",foreign"]) {
    const reply = await GET(request("GET", "stores=mine", undefined, saved, invalid));
    assert.equal(reply.status, 400);
  }
  assert.equal(f.calls.length, 0);
  assert.equal(f.commerce.length, 0);
  const foreign = await GET(request("GET", "stores=mine", undefined, saved, other));
  assert.equal(foreign.status, 403);
  assert.equal(f.commerce.length, 0);
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: { request: async (_key, _options, run) => run() } } });
  t.after(() => { if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator); else delete globalThis.navigator; });
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === "/api/admission?stores=mine") {
      assert.equal(new Headers(init.headers).get("X-Merchant-Context"), encoded);
      return GET(request("GET", "stores=mine", undefined, saved, init.headers["X-Merchant-Context"]));
    }
    return originalFetch(url, init);
  });
  assert.deepEqual(await readBrowserStanding(unicode, signal()), { actorId: unicode, stores: [] });
  assert.equal(f.commerce.length, 1);
  assert.equal(f.commerce[0].bearer, access);
});

test("Merchant availability BFF confirms only the exact authorized Store command receipt", async t => {
  const f = await fixture(t);
  const saved = pair(f.origin);
  const change = { operationId: "fixture-availability-01", expectedVersion: 1, weekly: [{ weekday: 0, opens: 480, closes: 1020 }], pausedUntil: null, preparationMinutes: 10, reason: "schedule" };
  for (const body of [
    JSON.stringify(change).replace('"expectedVersion":1', '"expectedVersion":1.00000000000000001'),
    JSON.stringify(change).replace('"weekday":0', '"weekday":1e-9999'),
  ]) {
    const ambiguous = new Request(request("PATCH", "availability=store-a", change, saved, actor), { body });
    assert.equal((await PATCH(ambiguous)).status, 400);
  }
  assert.equal(f.commerce.length, 0);
  assert.equal(f.calls.length, 0);
  const availability = { storeId: "store-a", timezone: "Asia/Aden", weekly: change.weekly,
    preparationMinutes: change.preparationMinutes, version: 2, actingActorId: actor, reason: change.reason };
  for (const altered of [{...availability, actingActorId: other}, {...availability, reason: "other"}, {...availability, weekly: []}]) {
    f.availabilityReceipt({availability: altered, replay: false});
    const result = await PATCH(request("PATCH", "availability=store-a", change, saved, actor));
    assert.equal(result.status, 503);
    assert.equal((await result.json()).code, "OPERATION_RESULT_UNKNOWN");
  }
  f.availabilityReceipt({availability, replay: true});
  const accepted = await PATCH(request("PATCH", "availability=store-a", change, saved, actor));
  assert.equal(accepted.status, 200);
  assert.deepEqual(await accepted.json(), {availability,replay:true});
  assert.equal(f.commerce.filter(c => c.method === "PATCH").length, 4);
});

test("Merchant native binding rejects malformed actors without clearing or forwarding credentials", async t => {
  const f = await fixture(t);
  for (const invalid of ["a".repeat(129), "\u0634".repeat(65), "\u{1f600}".repeat(33), "a\u0000b", "\u0085a", "a ", "\ud800"]) {
    const entries = [[key, access], [key + ".refresh.v1", refresh], [key + ".binding.v1", JSON.stringify({origin:f.origin, actorId:invalid})]];
    const stored = storage(entries);
    await assert.rejects(createMerchantNativeSession(stored, f.origin, f.dsh).withSession(signal(), () => assert.fail("unexpected dispatch"), actor), {code:"SESSION_BINDING_UNVERIFIED"});
    assert.deepEqual([...stored.values], entries);
  }
  assert.equal(f.calls.length, 0);
  assert.equal(f.commerce.length, 0);
});

test("Merchant native preserves a valid 128-byte actor starting with BOM", async t => {
  const actorId = "\ufeff" + "a".repeat(125);
  const f = await fixture(t, actorId);
  const stored = storage([[key, access], [key + ".refresh.v1", refresh], [key + ".binding.v1", JSON.stringify({ origin: f.origin, actorId })]]);
  const native = createMerchantNativeSession(stored, f.origin, f.dsh);
  assert.deepEqual(await native.withSession(signal(), (bearer, origin) => readMerchantDSHStanding(origin, bearer, signal()), actorId), { actorId, stores: [] });
  assert.equal(f.commerce.length, 1);
  assert.equal(f.commerce[0].bearer, access);
});

test("Merchant browser denies oversized actor contexts before contacting either owner", async t => {
  const f = await fixture(t);
  const oversized = "ش".repeat(65);
  for (const [saved, context] of [
    [pair(f.origin), encodeURIComponent(oversized)],
    [name() + "=" + cookie(f.origin, access, oversized), actor],
  ]) {
    assert.equal((await GET(request("GET", "stores=mine", undefined, saved, context))).status, 400);
  }
  assert.equal(f.calls.length, 0);
  assert.equal(f.commerce.length, 0);
});

test("Merchant browser rechecks authority before disclosing a rejected private read", async t => {
  const f = await fixture(t);
  f.denyCommerce();
  const read = () => GET(request("GET", "stores=mine", undefined, pair(f.origin), actor));
  const refusal = await read();
  assert.equal(refusal.status, 403);
  assert.equal((await refusal.json()).code, "STORE_ACCESS_DENIED");
  f.revokeAfter();
  const denied = await read();
  assert.equal(denied.status, 401);
  assert.equal((await denied.json()).code, "UNAUTHORIZED");
  assert.equal(f.commerce.length, 2);
});

test("Merchant native rechecks authority on rejected reads and writes", async t => {
  const f = await fixture(t);
  const saved = storage([[key, access], [key + ".refresh.v1", refresh],
    [key + ".binding.v1", JSON.stringify({ origin: f.origin, actorId: actor })]]);
  const native = createMerchantNativeSession(saved, f.origin, f.dsh);
  const refusal = new Error("owner rejection");
  await assert.rejects(native.withSession(signal(), async () => { throw refusal; }, actor), e => e === refusal);
  const abort = new AbortController();
  await assert.rejects(native.withSession(abort.signal, async () => {
    abort.abort();
    throw refusal;
  }, actor, true), { code: "OPERATION_RESULT_UNKNOWN" });
  f.denyCommerce();
  f.revokeAfter();
  await assert.rejects(native.withSession(signal(), (bearer, origin) =>
    readMerchantDSHStanding(origin, bearer, signal()), actor), { code: "OWNER_RESPONSE_STALE" });
});

test("Merchant native cannot begin credential issuance, rotation or logout without durable quarantine", async t => {
  const f = await fixture(t);
  const saved = storage();
  const put = saved.put;
  saved.put = async (k, v) => { if (k !== key + ".pending.v1") await put(k, v); };
  const native = createMerchantNativeSession(saved, f.origin, f.dsh);
  await assert.rejects(native.verify(ticket, "123456", signal()), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(f.calls.length, 0);
  await put(key, access);
  await put(key + ".refresh.v1", refresh);
  await put(key + ".binding.v1", JSON.stringify({ origin: f.origin, actorId: actor }));
  f.short();
  await assert.rejects(native.read(signal()), { code: "OPERATION_RESULT_UNKNOWN" });
  await assert.rejects(native.signOut(signal(), actor), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(f.calls.filter(c => c.method !== "GET").length, 0);
  assert.equal(f.family(), refresh);
  assert.equal(saved.values.get(key), access);
});

test("Merchant native retains recovery marker and binding until credential deletion is acknowledged", async t => {
  const f = await fixture(t);
  const saved = storage([[key, access], [key + ".refresh.v1", refresh],
    [key + ".binding.v1", JSON.stringify({ origin: f.origin, actorId: actor })]]);
  const remove = saved.remove;
  saved.remove = async k => { if (k !== key + ".refresh.v1") await remove(k); };
  const native = createMerchantNativeSession(saved, f.origin, f.dsh);
  await assert.rejects(native.signOut(signal(), actor), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(f.family(), null);
  assert.equal(saved.values.get(key + ".pending.v1"), "sign-out");
  assert.ok(saved.values.has(key + ".binding.v1"));
  saved.remove = remove;
  assert.deepEqual(await native.read(signal()), { enabled: true, session: null });
  assert.equal(saved.values.size, 0);
});

test("Merchant browser cannot confirm a private command rejection after losing authority", async t => {
  const f = await fixture(t);
  f.denyCommerce();
  const change = { operationId: "fixture-rejected-command", expectedVersion: 1,
    weekly: [{ weekday: 0, opens: 480, closes: 1020 }], pausedUntil: null, preparationMinutes: 10, reason: "schedule" };
  const write = () => PATCH(request("PATCH", "availability=store-a", change, pair(f.origin), actor));
  const refusal = await write();
  assert.equal(refusal.status, 403);
  assert.equal((await refusal.json()).code, "STORE_OPERATION_FORBIDDEN");
  f.revokeAfter();
  const lost = await write();
  assert.equal(lost.status, 503);
  assert.equal((await lost.json()).code, "OPERATION_RESULT_UNKNOWN");
  assert.equal(f.commerce.length, 2);
});

test("Merchant native refuses a foreign live short-lived bearer before rotation", async t => {
  const f = await fixture(t);
  f.short();
  const saved = storage([[key, access], [key + ".refresh.v1", refresh],
    [key + ".binding.v1", JSON.stringify({ origin: f.origin, actorId: other })]]);
  const native = createMerchantNativeSession(saved, f.origin, f.dsh);
  await assert.rejects(native.read(signal()), { code: "OWNER_RESPONSE_STALE" });
  assert.equal(f.calls.filter(c => c.method !== "GET").length, 0);
  assert.equal(f.live(), access);
  assert.equal(f.family(), refresh);
  assert.equal(saved.values.size, 3);
});

test("Merchant native recovery cannot revoke a live credential bound to another actor", async t => {
  const f = await fixture(t);
  const saved = storage([[key, access], [key + ".refresh.v1", refresh],
    [key + ".binding.v1", JSON.stringify({ origin: f.origin, actorId: other })],
    [key + ".pending.v1", "sign-out"]]);
  const native = createMerchantNativeSession(saved, f.origin, f.dsh);
  await assert.rejects(native.read(signal()), { code: "OWNER_RESPONSE_STALE" });
  assert.equal(f.calls.filter(c => c.method !== "GET").length, 0);
  assert.equal(f.live(), access);
  assert.equal(f.family(), refresh);
  assert.equal(saved.values.size, 4);
});

test("merchant verified logout rejects missing or malformed browser context", async t => {
  const f = await fixture(t);
  for (const context of [undefined, "", "%61", "%FF"]) {
    const result = await DELETE(request("DELETE", "", undefined, pair(f.origin), context));
    assert.equal(result.status, 400);
    assert.equal(result.headers.getSetCookie().length, 0);
  }
  assert.equal(f.calls.length, 0);
  assert.equal(f.family(), refresh);
});

test("merchant verified logout rejects unrelated actor without revocation", async t => {
  const f = await fixture(t);
  const result = await DELETE(request("DELETE", "", undefined, pair(f.origin), other));
  assert.equal(result.status, 409);
  assert.equal((await result.json()).code, "MERCHANT_CONTEXT_CHANGED");
  assert.equal(result.headers.getSetCookie().length, 0);
  assert.equal(f.calls.filter(call => call.method !== "GET").length, 0);
  assert.equal(f.family(), refresh);
});

test("merchant verified logout rejects a stale native actor", async t => {
  const f = await fixture(t);
  const saved = storage([[key, access], [key + ".refresh.v1", refresh],
    [key + ".binding.v1", JSON.stringify({ origin: f.origin, actorId: actor })]]);
  const before = [...saved.values];
  const native = createMerchantNativeSession(saved, f.origin, f.dsh);
  await assert.rejects(native.signOut(signal(), other), { code: "MERCHANT_CONTEXT_CHANGED" });
  assert.deepEqual([...saved.values], before);
  assert.equal(f.calls.filter(call => call.method !== "GET").length, 0);
  assert.equal(f.family(), refresh);
});

test("merchant installed recovery cannot revoke a live verified session", async t => {
  const f = await fixture(t);
  const saved = storage([[key, access], [key + ".refresh.v1", refresh],
    [key + ".binding.v1", JSON.stringify({ origin: f.origin, actorId: actor })]]);
  const native = createMerchantNativeSession(saved, f.origin, f.dsh);
  await assert.rejects(native.signOut(signal(), null), { code: "MERCHANT_CONTEXT_CHANGED" });
  const result = await DELETE(request("DELETE", "recovery=installed", undefined, pair(f.origin)));
  assert.equal(result.status, 409);
  assert.equal(result.headers.getSetCookie().length, 0);
  assert.equal(saved.values.has(key + ".pending.v1"), false);
  assert.equal(f.calls.filter(call => call.method !== "GET").length, 0);
  assert.equal(f.family(), refresh);
});

test("merchant explicit installed recovery clears the same known incomplete native family", async t => {
  const f = await fixture(t);
  const saved = storage([[key + ".refresh.v1", refresh],
    [key + ".binding.v1", JSON.stringify({ origin: f.origin, actorId: actor })]]);
  const native = createMerchantNativeSession(saved, f.origin, f.dsh);
  await assert.rejects(native.signOut(signal(), actor), { code: "MERCHANT_CONTEXT_CHANGED" });
  await assert.rejects(native.signOut(signal(), undefined), { code: "MERCHANT_CONTEXT_CHANGED" });
  await assert.rejects(native.signOut(AbortSignal.abort(), null));
  assert.equal(f.calls.length, 0);
  await native.signOut(signal(), null);
  assert.equal(saved.values.size, 0);
  assert.equal(f.family(), null);
});

test("merchant recovery selector is explicit and exclusive of verified actor context", async t => {
  const f = await fixture(t);
  const saved = name() + ".refresh=" + cookie(f.origin, refresh);
  for (const [query, context] of [["recovery=installed&recovery=installed", undefined],
    ["recovery=installed&extra=1", undefined], ["recovery=installed", actor], ["recovery=unknown", undefined]]) {
    const rejected = await DELETE(request("DELETE", query, undefined, saved, context));
    assert.equal(rejected.status, 400);
    assert.equal(rejected.headers.getSetCookie().length, 0);
  }
  assert.equal((await DELETE(request("DELETE", "", undefined, saved, actor))).status, 409);
  assert.equal(f.calls.length, 0);
  const result = await DELETE(request("DELETE", "recovery=installed", undefined, saved));
  assert.equal(result.status, 204);
  assert.equal(f.family(), null);
  assert.ok(result.headers.getSetCookie().every(value => value.endsWith("Max-Age=0")));
});

test("merchant verified logout rejects storage replacement before creating a marker", async t => {
  const f = await fixture(t);
  const saved = storage([[key, access], [key + ".refresh.v1", refresh],
    [key + ".binding.v1", JSON.stringify({ origin: f.origin, actorId: actor })]]);
  const get = saved.get;
  let reads = 0;
  saved.get = async k => {
    if (k === key && ++reads === 2) saved.values.set(key + ".binding.v1",
      JSON.stringify({ origin: f.origin, actorId: other }));
    return get(k);
  };
  const native = createMerchantNativeSession(saved, f.origin, f.dsh);
  await assert.rejects(native.signOut(signal(), actor), { code: "MERCHANT_CONTEXT_CHANGED" });
  assert.equal(saved.values.has(key + ".pending.v1"), false);
  assert.equal(f.calls.filter(call => call.method !== "GET").length, 0);
  assert.equal(f.family(), refresh);
});

test("merchant browser logout captures verified context or explicit recovery under the existing lock", async t => {
  const { signOutBrowserAdmission } = await import("./merchant-owner-web.ts");
  const f = await fixture(t);
  const previous = Object.getOwnPropertyDescriptor(navigator, "locks");
  let locks = 0;
  Object.defineProperty(navigator, "locks", { configurable: true, value: {
    request: async (name, options, run) => {
      assert.equal(name, "bthwani.merchant.session");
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
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (!String(url).startsWith("/api/admission")) return originalFetch(url, init);
    assert.equal(init.method, "DELETE");
    const query = new URL(url, browser).search.slice(1);
    const context = new Headers(init.headers).get("X-Merchant-Context");
    return DELETE(request("DELETE", query, undefined, pair(f.origin), context ?? undefined));
  });
  await assert.rejects(signOutBrowserAdmission(signal(), undefined), { code: "MERCHANT_CONTEXT_CHANGED" });
  assert.equal(locks, 0);
  await assert.rejects(signOutBrowserAdmission(signal(), other), { code: "MERCHANT_CONTEXT_CHANGED" });
  await assert.rejects(signOutBrowserAdmission(signal(), null), { code: "MERCHANT_CONTEXT_CHANGED" });
  assert.equal(f.family(), refresh);
  await signOutBrowserAdmission(signal(), actor);
  assert.equal(locks, 3);
  assert.equal(f.family(), null);
});

test("merchant revoked access requires explicit installed recovery of the original known family", async t => {
  const f = await fixture(t);
  const saved = storage([[key, access], [key + ".refresh.v1", refresh],
    [key + ".binding.v1", JSON.stringify({ origin: f.origin, actorId: actor })]]);
  const native = createMerchantNativeSession(saved, f.origin, f.dsh);
  f.revokeAfter();
  await readMerchantDSHStanding(f.dsh, access, signal());
  assert.equal(f.live(), null);
  await assert.rejects(native.signOut(signal(), actor), { status: 401 });
  assert.equal((await DELETE(request("DELETE", "", undefined, pair(f.origin), actor))).status, 401);
  assert.equal(saved.values.has(key + ".pending.v1"), false);
  assert.equal(f.family(), refresh);
  const result = await DELETE(request("DELETE", "recovery=installed", undefined, pair(f.origin)));
  assert.equal(result.status, 204);
  assert.equal(f.family(), null);
  await native.signOut(signal(), null);
  assert.equal(saved.values.size, 0);
});

test("legacy and foreign environment cookie names never reach the current merchant owner", async t => {
  const f = await fixture(t);
  const prior = "http://127.0.0.1:3201";
  const old = isolatedIdentityCredentialKey(prior, "bthwani_merchant_admission") + "=" + cookie(prior, access) +
    "; bthwani_merchant_admission=" + access;
  const result = await GET(request("GET", "", undefined, old));
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { enabled: true, session: null, renewalRequired: false });
  assert.equal(result.headers.getSetCookie().length, 0);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.commerce, []);
});

test("Merchant private receipts cannot extend the original session lifetime", async t => {
  for (const writing of [false, true]) {
    await t.test(writing ? "write uncertainty" : "read rejection", async child => {
      let now = Date.now();
      child.mock.method(Date, "now", () => now);
      const f = await fixture(child);
      const saved = storage([[key, access], [key + ".refresh.v1", refresh],
        [key + ".binding.v1", JSON.stringify({ origin: f.origin, actorId: actor })]]);
      const native = createMerchantNativeSession(saved, f.origin, f.dsh);
      let dispatched = 0;
      await assert.rejects(native.withSession(signal(), async () => {
        dispatched++;
        now += 600000;
        // A contradictory later owner receipt cannot extend a prior operation.
        f.short();
        return { actorId: actor };
      }, actor, writing), { code: writing ? "OPERATION_RESULT_UNKNOWN" : "OWNER_RESPONSE_STALE" });
      assert.equal(dispatched, 1);
      assert.equal(saved.values.get(key), access);
      assert.equal(f.calls.filter(c => c.method !== "GET").length, 0);
    });
  }
});

test("Merchant native private receipts reject storage changes during final owner readback", async t => {
  for (const writing of [false, true]) {
    await t.test(writing ? "write uncertainty" : "read rejection", async child => {
      const f = await fixture(child);
      const saved = storage([[key, access], [key + ".refresh.v1", refresh],
        [key + ".binding.v1", JSON.stringify({ origin: f.origin, actorId: actor })]]);
      const native = createMerchantNativeSession(saved, f.origin, f.dsh);
      await assert.rejects(native.withSession(signal(), async () => {
        f.onVerified(() => saved.values.set(key, nextAccess));
        return { actorId: actor };
      }, actor, writing), { code: writing ? "OPERATION_RESULT_UNKNOWN" : "OWNER_RESPONSE_STALE" });
      assert.equal(saved.values.get(key), nextAccess);
      assert.equal(f.calls.filter(c => c.method !== "GET").length, 0);
    });
  }
});

test("Merchant browser private receipts cannot extend the original session lifetime", async t => {
  for (const writing of [false, true]) {
    await t.test(writing ? "write uncertainty" : "read rejection", async child => {
      let now = Date.now();
      child.mock.method(Date, "now", () => now);
      const f = await fixture(child);
      f.onPeer(() => { now += 600000; f.short(); });
      const change = { operationId: "fixture-expiry-receipt", expectedVersion: 1,
        weekly: [{ weekday: 0, opens: 480, closes: 1020 }], pausedUntil: null, preparationMinutes: 10, reason: "schedule" };
      f.availabilityReceipt({ availability: { storeId: "store-a", timezone: "Asia/Aden", weekly: change.weekly,
        preparationMinutes: change.preparationMinutes, version: 2, actingActorId: actor, reason: change.reason }, replay: false });
      const response = writing
        ? await PATCH(request("PATCH", "availability=store-a", change, pair(f.origin), actor))
        : await GET(request("GET", "stores=mine", undefined, pair(f.origin), actor));
      assert.equal(response.status, writing ? 503 : 401);
      assert.deepEqual(await response.json(), { code: writing ? "OPERATION_RESULT_UNKNOWN" : "UNAUTHORIZED" });
      assert.equal(f.commerce.length, 1);
      assert.equal(f.calls.filter(c => c.method !== "GET").length, 0);
    });
  }
});

test("browser catalog preserves the admitted raw search selector to the DSH owner", async t => {
  const f = await fixture(t);
  const saved = pair(f.origin);
  const terms = ["\uFEFF", "\uFEFFقهوة\uFEFF", "\u0085\u2003", " \u{1F600}%_ ", ""];
  for (const q of terms) {
    const response = await GET(request("GET", new URLSearchParams({ catalog: "store-a", q }).toString(), undefined, saved, actor));
    assert.equal(response.status, 200);
  }
  assert.deepEqual(f.commerce.map(c => new URL(c.path, f.dsh).searchParams.get("q")), terms);
});

test("browser cannot convert a contradictory DSH creation receipt into success", async t => {
  const f = await fixture(t);
  const command = { operationId: "create-draft-0001", name: "Draft", priceYer: "100", stockUnits: 2 };
  const offer = { id: "of-new", storeId: "store-a", productId: "p-new", variantId: "v-new",
    name: command.name, priceYer: command.priceYer, stockUnits: command.stockUnits, draftVersion: 1,
    productActive: false, variantSellable: false, requiredAttributesValid: false, published: false, available: false };
  for (const [status, replay, expected] of [[200, false, 503], [201, true, 503], [201, false, 201], [200, true, 200]]) {
    f.catalogDraftReply({ status, body: { offer, replay } });
    const response = await POST(request("POST", "catalog=store-a", command, pair(f.origin), actor));
    assert.equal(response.status, expected);
    const body = await response.json();
    if (expected === 503) assert.deepEqual(body, { code: "OPERATION_RESULT_UNKNOWN" });
    else assert.deepEqual(body, { draft: { offer, replay } });
  }
  assert.equal(f.commerce.length, 4);
});

test("Merchant installed retirement refuses another actor or role at Identity without clearing credentials", async t => {
  const f = await fixture(t);
  const nativeKey = key + ".refresh.v1";
  for (const [id, role] of [[other, "merchant"], [actor, "customer"]]) {
    f.familyContext(id, role);
    const saved = storage([[key, access], [nativeKey, refresh],
      [key + ".binding.v1", JSON.stringify({ origin: f.origin, actorId: actor })]]);
    const native = createMerchantNativeSession(saved, f.origin, f.dsh);
    const result = await DELETE(request("DELETE", "", undefined, pair(f.origin), actor));
    assert.equal(result.status, 409);
    assert.deepEqual(await result.json(), { code: "MERCHANT_CONTEXT_CHANGED" });
    assert.equal(result.headers.getSetCookie().length, 0);
    await assert.rejects(native.signOut(signal(), actor), { code: "MERCHANT_CONTEXT_CHANGED" });
    assert.equal(saved.values.get(nativeKey), refresh);
    assert.equal(saved.values.get(key), access);
    assert.equal(f.family(), refresh);
    assert.equal(f.live(), access);
    assert.equal(f.calls.filter(c => c.method === "DELETE" && c.path === ids.getVerifiedIdentitySession.path).length, 0);
  }
});

test("installed recovery cannot revoke a replaced snapshot after owner verification", async t => {
  const f = await fixture(t);
  const bindingKey = key + ".binding.v1";
  const refreshKey = key + ".refresh.v1";
  const pendingKey = key + ".pending.v1";
  const saved = storage([[key, access], [refreshKey, refresh],
    [bindingKey, JSON.stringify({ origin: f.origin, actorId: actor })], [pendingKey, "refreshing"]]);
  f.onVerified(() => {
    saved.values.set(key, nextAccess);
    saved.values.set(refreshKey, nextRefresh);
    saved.values.set(bindingKey, JSON.stringify({ origin: f.origin, actorId: other }));
  });
  await assert.rejects(createMerchantNativeSession(saved, f.origin, f.dsh).read(signal()), { code: "OWNER_RESPONSE_STALE" });
  assert.equal(saved.values.get(key), nextAccess);
  assert.equal(saved.values.get(refreshKey), nextRefresh);
  assert.equal(saved.values.get(pendingKey), "refreshing");
  assert.equal(f.family(), refresh);
  assert.equal(f.live(), access);
  assert.equal(f.calls.filter(call => call.method === "DELETE").length, 0);
});

test("Merchant refresh-only installed recovery refuses a mismatched owner family", async t => {
  const f = await fixture(t);
  f.familyContext(other, "merchant");
  const saved = storage([[key + ".refresh.v1", refresh],
    [key + ".binding.v1", JSON.stringify({ origin: f.origin, actorId: actor })]]);
  const native = createMerchantNativeSession(saved, f.origin, f.dsh);
  const result = await DELETE(request("DELETE", "recovery=installed", undefined, name() + ".refresh=" + cookie(f.origin, refresh)));
  assert.equal(result.status, 409);
  assert.equal(result.headers.getSetCookie().length, 0);
  await assert.rejects(native.signOut(signal(), null), { code: "MERCHANT_CONTEXT_CHANGED" });
  assert.equal(saved.values.get(key + ".refresh.v1"), refresh);
  assert.equal(f.family(), refresh);
});

test("Merchant renewal rejects a foreign refresh family before rotation in browser and installed transport", async t => {
  const f = await fixture(t);
  f.short();
  for (const [id, role] of [[other, "merchant"], [actor, "customer"]]) {
    f.familyContext(id, role);
    for (const cookies of [pair(f.origin), name() + ".refresh=" + cookie(f.origin, refresh)]) {
      const result = await POST(request("POST", "", { refresh: true }, cookies));
      assert.equal(result.status, 409);
      assert.deepEqual(await result.json(), { code: "MERCHANT_CONTEXT_CHANGED" });
      assert.equal(result.headers.getSetCookie().length, 0);
    }
    const saved = storage([[key, access], [key + ".refresh.v1", refresh],
      [key + ".binding.v1", JSON.stringify({ origin: f.origin, actorId: actor })]]);
    const native = createMerchantNativeSession(saved, f.origin, f.dsh);
    await assert.rejects(native.read(signal()), { code: "SESSION_CONTEXT_CHANGED" });
    assert.equal(saved.values.get(key), access);
    assert.equal(saved.values.get(key + ".refresh.v1"), refresh);
    assert.equal(saved.values.get(key + ".pending.v1"), "refreshing");
    assert.equal(f.family(), refresh);
    assert.equal(f.live(), access);
    assert.equal(f.calls.filter(c => c.method === "DELETE").length, 0);
  }
});
