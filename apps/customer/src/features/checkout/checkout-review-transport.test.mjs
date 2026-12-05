import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { test } from "node:test";
import { isolatedNativeDshOrigin } from "@bthwani/dsh";
import { identityOperations } from "@bthwani/identity";
import { POST } from "../../../app/api/customer-auth/checkout-review+api.ts";
import { customerCookieName } from "../access/customer-session-cookie.ts";
import { createCartDisplayLifetime } from "../cart/cart-session.ts";
import { runCheckoutReview } from "./checkout-review-read.ts";
import { readCheckoutReview } from "./checkout-review-transport.web.ts";

const cookieOwner = () => process.env.BTHWANI_ISOLATED_IDENTITY_ORIGIN ?? "http://127.0.0.1:18102";
const actorId = "customer-a";
const storeId = "store-a";
const token = Buffer.alloc(32, 14).toString("base64url");
const browser = "http://localhost:18101";
const route = "/api/customer-auth/checkout-review";
const input = { expectedCartVersion: 4, salesChannel: "DIRECT", recipientPurpose: "SELF", fulfillmentMode: "CUSTOMER_PICKUP" };
const review = {
  actorId, storeId, cartVersion: 4, salesChannel: "DIRECT", recipientPurpose: "SELF", fulfillmentMode: "CUSTOMER_PICKUP",
  merchandise: { actorId, storeId, cartVersion: 4, lines: [{ offerId: "offer-a", variantId: "variant-a", quantity: 2, unitYer: "550", lineTotalYer: "1100" }], merchandiseSubtotalYer: "1100", checkoutReady: false },
  storeSchedule: { status: "OPEN_BY_SCHEDULE", version: 3 }, checkoutReady: false,
  cityFulfillmentPolicy: { storeRelation: "DIRECT", status: "UNCONFIGURED" },
  blockers: ["FULFILLMENT_MODE_NOT_ADMITTED", "PAYABLE_QUOTE_NOT_AVAILABLE", "PAYMENT_ALLOCATION_NOT_AVAILABLE"],
};
const session = () => ({ actorId, role: "customer", sessionExpiresAt: new Date(Date.now() + 120000).toISOString() });
const json = (value, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
const signal = () => AbortSignal.timeout(5000);

function request(body = input, extra = {}, query = "?storeId=store-a") {
  return new Request(browser + route + query, { method: "POST", headers: {
    Host: new URL(browser).host, Origin: browser, "Sec-Fetch-Site": "same-origin",
    Cookie: customerCookieName(cookieOwner()) + "=" + token + "|" + encodeURIComponent(cookieOwner()) + "|" + encodeURIComponent(actorId), "X-Customer-Context": actorId,
    "Content-Type": "application/json", ...extra,
  }, body: JSON.stringify(body) });
}
async function listen(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  return "http://127.0.0.1:" + server.address().port;
}
async function owners(t) {
  let current = session(), value = review, revoked = false, revokeAfter = false, status = 200;
  const calls = [];
  const send = (res, code, data) => { res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(data)); };
  const identity = await listen(t, (req, res) => {
    assert.equal(req.url, identityOperations.getVerifiedIdentitySession.path);
    assert.equal(req.headers.authorization, "Bearer " + token);
    if (revoked) res.setHeader("WWW-Authenticate", 'Bearer realm="identity"');
    return revoked ? send(res, 401, { error: "UNAUTHORIZED" }) : send(res, 200, current);
  });
  const owner = await listen(t, async (req, res) => {
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/v1/carts/store-a/checkout-review");
    assert.equal(req.headers.authorization, "Bearer " + token);
    let body = ""; for await (const chunk of req) body += chunk;
    calls.push(JSON.parse(body));
    if (revokeAfter) revoked = true;
    send(res, status, value);
  });
  const config = { BTHWANI_ISOLATED_TEST_MODE: "true", BTHWANI_ISOLATED_CUSTOMER_WEB_ORIGIN: browser,
    BTHWANI_ISOLATED_IDENTITY_ORIGIN: identity, BTHWANI_ISOLATED_DSH_ORIGIN: owner };
  const previous = Object.fromEntries(Object.keys(config).map(key => [key, process.env[key]]));
  Object.assign(process.env, config);
  t.after(() => { for (const [key, val] of Object.entries(previous)) { if (val === undefined) delete process.env[key]; else process.env[key] = val; } });
  return { calls, setCurrent: v => { current = v; }, setValue: v => { value = v; }, setStatus: v => { status = v; }, revoke: () => { revokeAfter = true; } };
}

test("route forwards only an admitted non-payable review and rereads Identity", async t => {
  const state = await owners(t);
  const response = await POST(request());
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await response.json(), review);
  assert.deepEqual(state.calls, [input]);
  state.revoke();
  assert.equal((await POST(request())).status, 401);
});
test("route rejects foreign origins, caller bearer, malformed selectors and input before DSH", async t => {
  const state = await owners(t);
  assert.equal((await POST(request(input, { Origin: "http://other.test" }))).status, 403);
  assert.equal((await POST(request(input, { Authorization: "Bearer forged" }))).status, 403);
  assert.equal((await POST(request(input, {}, "?storeId=store-a&storeId=store-b"))).status, 400);
  assert.equal((await POST(request({ ...input, total: 1 }))).status, 400);
  assert.equal((await POST(request(input, { "X-Customer-Context": "other" }))).status, 403);
  assert.equal((await POST(request(input, { Cookie: "" }))).status, 401);
  assert.deepEqual(state.calls, []);
});
test("route rejects forged owner receipt and unavailable configuration", async t => {
  const state = await owners(t);
  state.setValue({ ...review, checkoutReady: true });
  assert.equal((await POST(request())).status, 503);
  const { cityFulfillmentPolicy: _policy, ...missingPolicy } = review;
  state.setValue(missingPolicy);
  assert.equal((await POST(request())).status, 503);
  delete process.env.BTHWANI_ISOLATED_DSH_ORIGIN;
  assert.equal((await POST(request())).status, 503);
  assert.equal(state.calls.length, 2);
});
test("browser sends exact same-origin input and rejects changed identity", async t => {
  const state = await owners(t);
  const old = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: { request: (_name, _options, run) => run() } } });
  t.after(() => { if (old) Object.defineProperty(globalThis, "navigator", old); else delete globalThis.navigator; });
  const realFetch = globalThis.fetch;
  let count = 0, swap = false;
  const expiresAt = Date.now() + 120000;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url === "/api/customer-auth") return json({ enabled: true, renewalRequired: false, session: { ...session(), sessionExpiresAt: new Date(expiresAt).toISOString(), actorId: swap && count > 0 ? "other" : actorId } });
    if (typeof url === "string" && url.startsWith(route)) {
      assert.equal(options.credentials, "same-origin"); assert.equal(options.redirect, "error");
      assert.equal(options.headers.Authorization, undefined);
      count++;
      return POST(request(JSON.parse(options.body), options.headers));
    }
    return realFetch(url, options);
  });
  assert.deepEqual(await readCheckoutReview(actorId, storeId, input, signal()), { kind: "ready", review, expiresAt });
  count = 0; swap = true;
  assert.deepEqual(await readCheckoutReview(actorId, storeId, input, signal()), { kind: "signed-out" });
  assert.equal(state.calls.length, 2);
});
test("native owner selection and read abort never admit a late receipt", async () => {
  assert.equal(isolatedNativeDshOrigin("android", false, "http://10.0.2.2:3201", "http://10.0.2.2:3202", true), "http://10.0.2.2:3202");
  assert.equal(isolatedNativeDshOrigin("android", true, "http://10.0.2.2:3201", "http://10.0.2.2:3202", true), null);
  assert.equal(isolatedNativeDshOrigin("android", false, "http://10.0.2.2:3201", "http://10.0.2.2:3201", true), null);
  assert.equal(isolatedNativeDshOrigin("android", true, "http://127.0.0.1:3211", "http://127.0.0.1:3212", true), "http://127.0.0.1:3212");
  const controller = new AbortController();
  const pending = runCheckoutReview(actorId, storeId, input, controller.signal, async () => new Promise(() => {}));
  controller.abort();
  assert.deepEqual(await pending, { kind: "unavailable" });
  assert.deepEqual(await runCheckoutReview(actorId, storeId, input, controller.signal, async () => assert.fail("dispatch after abort")), { kind: "unavailable" });
});

test("route preserves exact admitted conflicts without disclosing stale identity", async t => {
  const state = await owners(t);
  state.setStatus(409); state.setValue({ error: "CART_VERSION_CONFLICT" });
  const conflict = await POST(request());
  assert.equal(conflict.status, 409);
  assert.deepEqual(await conflict.json(), { error: "CART_VERSION_CONFLICT" });
  state.setValue({ error: "NOT_AN_ADMITTED_CONFLICT" });
  assert.equal((await POST(request())).status, 503);
  state.setValue({ error: "CART_VERSION_CONFLICT" }); state.revoke();
  assert.equal((await POST(request())).status, 401);
});
test("route refuses encoded or malformed bodies and invalid context", async t => {
  const state = await owners(t);
  for (const extra of [{ "Content-Encoding": "gzip" }, { "X-Customer-Context": "%" }, { "X-Customer-Context": "" }, { Cookie: customerCookieName(cookieOwner()) + "=invalid" }, { "Content-Type": "text/plain" }]) {
    assert.equal((await POST(request(input, extra))).status, 400);
  }
  assert.equal((await POST(request(input, {}, "?storeId=../x"))).status, 400);
  assert.deepEqual(state.calls, []);
});
test("browser does not admit unavailable, denied, malformed or stale owner data", async t => {
  const old = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: { request: (_name, _options, run) => run() } } });
  t.after(() => { if (old) Object.defineProperty(globalThis, "navigator", old); else delete globalThis.navigator; });
  let state, reply, after, count;
  t.mock.method(globalThis, "fetch", async url => {
    if (url === "/api/customer-auth") {
      count++;
      return json(count === 1 || after === undefined ? state : after);
    }
    return reply;
  });
  const enabled = { enabled: true, renewalRequired: false, session: session() };
  const disabled = { enabled: false, renewalRequired: false, session: null };
  const signedOut = { enabled: true, renewalRequired: false, session: null };
  for (const [before, owner, next, expected] of [
    [disabled, undefined, undefined, "unavailable"],
    [signedOut, undefined, undefined, "signed-out"],
    [{ ...enabled, session: { ...session(), actorId: "other" } }, undefined, undefined, "signed-out"],
    [{ ...enabled, session: { ...session(), sessionExpiresAt: new Date(0).toISOString() } }, undefined, undefined, "unavailable"],
    [enabled, Response.json(review), undefined, "unavailable"],
    [enabled, json({}, 401), undefined, "unavailable"],
    [enabled, json({}, 403), undefined, "unavailable"],
    [enabled, json({}, 409), undefined, "unavailable"],
    [enabled, json({ ...review, checkoutReady: true }), undefined, "unavailable"],
    [enabled, json(review), disabled, "unavailable"],
    [enabled, json(review), signedOut, "signed-out"],
    [enabled, json(review), { ...enabled, session: { ...session(), sessionExpiresAt: new Date(0).toISOString() } }, "unavailable"],
  ]) {
    state = before; reply = owner; after = next; count = 0;
    assert.deepEqual(await readCheckoutReview(actorId, storeId, input, signal()), { kind: expected });
  }
});
test("shared read preserves the admitted scalar input and rejects invalid destinations", async t => {
  for (const args of [
    ["ios", false, "http://10.0.2.2:3201", "http://10.0.2.2:3202"],
    ["android", false, undefined, "http://10.0.2.2:3202"],
    ["android", false, "http://10.0.2.2:3201", undefined],
    ["android", false, "https://10.0.2.2:3201", "http://10.0.2.2:3202"],
    ["android", false, "http://10.0.2.2:3201", "http://127.0.0.1:3202"],
    ["android", false, "http://10.0.2.2:3201", "http://10.0.2.2:99999"],
  ]) assert.equal(isolatedNativeDshOrigin(...args, true), null);
  const mutable = { ...input };
  const expiresAt = Date.now() + 120000;
  const pending = runCheckoutReview(actorId, storeId, mutable, signal(), async submitted => {
    await Promise.resolve(); assert.deepEqual(submitted, input); assert.equal(Object.isFrozen(submitted), true);
    return { kind: "ready", review, expiresAt };
  });
  mutable.expectedCartVersion = 5;
  assert.deepEqual(await pending, { kind: "ready", review, expiresAt });
  for (const [actor, store, command] of [["", storeId, input], [actorId, "../store", input], [actorId, storeId, { ...input, total: 3 }]]) {
    assert.deepEqual(await runCheckoutReview(actor, store, command, signal(), async () => assert.fail("invalid dispatch")), { kind: "unavailable" });
  }
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const slow = runCheckoutReview(actorId, storeId, input, new AbortController().signal, async () => new Promise(() => {}));
  t.mock.timers.tick(12000);
  assert.deepEqual(await slow, { kind: "unavailable" });
});

test("route refuses cross-owner configuration and verifies denial after the actual SDK exchange", async t => {
  const state = await owners(t);
  const origin = process.env.BTHWANI_ISOLATED_DSH_ORIGIN;
  for (const value of ["https://127.0.0.1:3202", "http://127.0.0.1:99999", "http://127.0.0.1:18101", process.env.BTHWANI_ISOLATED_IDENTITY_ORIGIN]) {
    process.env.BTHWANI_ISOLATED_DSH_ORIGIN = value;
    assert.equal((await POST(request())).status, 503);
  }
  process.env.BTHWANI_ISOLATED_DSH_ORIGIN = origin;
  assert.equal((await POST(request(input, { "X-Customer-Context": "%63ustomer-a" }))).status, 400);
  state.setCurrent({ ...session(), role: "merchant" });
  assert.equal((await POST(request())).status, 403);
  state.setCurrent(session());
  assert.deepEqual(state.calls, []);
  for (const [status, expected, error] of [[400,400,"INVALID_REQUEST"], [401,401,"UNAUTHORIZED_OR_OWNER_UNAVAILABLE"], [403,403,"UNAUTHORIZED_OR_OWNER_UNAVAILABLE"], [500,503,"OWNER_UNAVAILABLE"], [400,503,"OWNER_UNAVAILABLE"]]) {
    state.setStatus(status); state.setValue({ error });
    assert.equal((await POST(request())).status, expected);
  }
});
test("shared read maps typed session refusal without accepting arbitrary errors", async () => {
  const { DshPublicError } = await import("@bthwani/dsh");
  const { IdentityClientError } = await import("@bthwani/identity");
  assert.deepEqual(await runCheckoutReview(actorId, storeId, input, signal(), async () => {
    throw new IdentityClientError(401, "UNAUTHORIZED");
  }), { kind: "signed-out" });
  assert.deepEqual(await runCheckoutReview(actorId, storeId, input, signal(), async () => {
    throw new DshPublicError(403, "FORBIDDEN");
  }), { kind: "unavailable" });
  assert.deepEqual(await runCheckoutReview(actorId, storeId, input, signal(), async () => { throw new Error("unavailable"); }), { kind: "unavailable" });
  for (const [actor, store] of [[null, storeId], [actorId, null]]) {
    assert.deepEqual(await runCheckoutReview(actor, store, input, signal(), async () => assert.fail("invalid dispatch")), { kind: "unavailable" });
  }
});

test("verified customer survives a commerce refusal; only Identity establishes sign-out", async t => {
  const state = await owners(t);
  const old = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: { request: (_name, _options, run) => run() } } });
  t.after(() => { if (old) Object.defineProperty(globalThis, "navigator", old); else delete globalThis.navigator; });
  const realFetch = globalThis.fetch;
  let reads = 0, lost = false;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url === "/api/customer-auth") {
      reads++;
      return json({ enabled: true, renewalRequired: false, session: lost && reads > 1 ? null : session() });
    }
    if (typeof url === "string" && url.startsWith(route)) return POST(request(JSON.parse(options.body), options.headers));
    return realFetch(url, options);
  });
  for (const status of [401, 403]) {
    state.setStatus(status); state.setValue({ error: "UNAUTHORIZED_OR_OWNER_UNAVAILABLE" }); reads = 0;
    assert.deepEqual(await readCheckoutReview(actorId, storeId, input, signal()), { kind: "unavailable" });
    assert.equal(reads, 2);
  }
  reads = 0; lost = true;
  state.revoke();
  assert.deepEqual(await readCheckoutReview(actorId, storeId, input, signal()), { kind: "signed-out" });
  assert.equal(reads, 2);
});
test("unclassified commerce and Identity errors cannot discard the review draft", async () => {
  const { DshPublicError } = await import("@bthwani/dsh");
  const { IdentityClientError } = await import("@bthwani/identity");
  for (const error of [new DshPublicError(403, "FORBIDDEN"), new DshPublicError(401, "UNAUTHORIZED_OR_OWNER_UNAVAILABLE"), new IdentityClientError(403, "OWNER_RESPONSE_INVALID")]) {
    assert.deepEqual(await runCheckoutReview(actorId, storeId, input, signal(), async () => { throw error; }), { kind: "unavailable" });
  }
});

test("all admitted checkout conflicts survive the owner and browser boundary with current Identity", async t => {
  const state = await owners(t);
  const old = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: { request: (_name, _options, run) => run() } } });
  t.after(() => { if (old) Object.defineProperty(globalThis, "navigator", old); else delete globalThis.navigator; });
  const realFetch = globalThis.fetch;
  let reads = 0, lost = false;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url === "/api/customer-auth") {
      reads++;
      return json({ enabled: true, renewalRequired: false, session: lost && reads > 1 ? null : session() });
    }
    if (typeof url === "string" && url.startsWith(route)) return POST(request(JSON.parse(options.body), options.headers));
    return realFetch(url, options);
  });
  state.setStatus(409);
  for (const code of ["CART_VERSION_CONFLICT", "CART_EMPTY_OR_TOO_LARGE", "CART_LINE_UNAVAILABLE",
    "MERCHANDISE_AMOUNT_OUT_OF_RANGE", "SALES_CHANNEL_NOT_ELIGIBLE", "ADDRESS_OR_SERVICEABILITY_UNAVAILABLE", "ADDRESS_VERSION_CONFLICT"]) {
    state.setValue({ error: code });
    const response = await POST(request());
    assert.equal(response.status, 409, code);
    assert.deepEqual(await response.json(), { error: code });
    reads = 0;
    const outcome = await readCheckoutReview(actorId, storeId, input, signal());
    assert.equal(outcome.kind, "conflict");
    assert.equal(outcome.code, code);
    assert.ok(outcome.expiresAt > Date.now());
    assert.equal(reads, 2);
  }
  for (const invalid of [{ error: "UNKNOWN" }, { error: "CART_VERSION_CONFLICT", actorId }, { error: "__proto__" }]) {
    state.setValue(invalid); reads = 0;
    assert.deepEqual(await readCheckoutReview(actorId, storeId, input, signal()), { kind: "unavailable" });
  }
  state.setValue({ error: "CART_VERSION_CONFLICT" }); reads = 0; lost = true;
  assert.deepEqual(await readCheckoutReview(actorId, storeId, input, signal()), { kind: "signed-out" });
});

test("conflict recovery is finite and preserves only owner-admitted reasons", async () => {
  const { DshPublicError } = await import("@bthwani/dsh");
  const { checkoutConflictRecovery, checkoutReviewFailure, parseCheckoutReviewConflict } = await import("./checkout-review-read.ts");
  const targets = {
    CART_VERSION_CONFLICT: "cart", CART_EMPTY_OR_TOO_LARGE: "cart", CART_LINE_UNAVAILABLE: "cart",
    MERCHANDISE_AMOUNT_OUT_OF_RANGE: "cart", SALES_CHANNEL_NOT_ELIGIBLE: "channel",
    ADDRESS_OR_SERVICEABILITY_UNAVAILABLE: "address", ADDRESS_VERSION_CONFLICT: "address",
  };
  assert.deepEqual(Object.keys(checkoutConflictRecovery).sort(), Object.keys(targets).sort());
  for (const [code, target] of Object.entries(targets)) {
    assert.equal(checkoutConflictRecovery[code].target, target);
    assert.ok(checkoutConflictRecovery[code].message.length > 0);
    assert.deepEqual(checkoutReviewFailure(new DshPublicError(409, code)), { kind: "conflict", code });
    assert.deepEqual(parseCheckoutReviewConflict({ error: code }), { kind: "conflict", code });
    assert.deepEqual(checkoutReviewFailure(new DshPublicError(403, code)), { kind: "unavailable" });
  }
  for (const body of [null, [], 42, {}, { error: null }, { error: "__proto__" }, { error: "CART_VERSION_CONFLICT", actorId }]) {
    assert.deepEqual(parseCheckoutReviewConflict(body), { kind: "unavailable" });
  }
  for (const error of [new Error("CART_VERSION_CONFLICT"), new DshPublicError(409, "UNKNOWN")]) {
    assert.deepEqual(checkoutReviewFailure(error), { kind: "unavailable" });
  }
});

test("checkout review admits only evidence within the earliest verified session lifetime", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: { request: (_name, _options, run) => run() } } });
  t.after(() => { if (previous) Object.defineProperty(globalThis, "navigator", previous); else delete globalThis.navigator; });
  const earliest = Date.now() + 30000;
  const later = earliest + 60000;
  let reads = 0;
  t.mock.method(globalThis, "fetch", async url => {
    if (url === "/api/customer-auth") {
      return json({ enabled: true, renewalRequired: false, session: { ...session(), sessionExpiresAt: new Date(++reads === 1 ? earliest : later).toISOString() } });
    }
    return json(review);
  });
  assert.deepEqual(await readCheckoutReview(actorId, storeId, input, signal()), { kind: "ready", review, expiresAt: earliest });
  assert.equal(reads, 2);
  for (const expiresAt of [undefined, NaN, Infinity, Date.now() - 1]) {
    assert.deepEqual(await runCheckoutReview(actorId, storeId, input, signal(), async () => ({ kind: "ready", review, expiresAt })), { kind: "unavailable" });
  }
});

test("checkout review rejects late completion even before a delayed deadline timer runs", async t => {
  let monotonic = 100;
  t.mock.method(performance, "now", () => monotonic);
  const expiresAt = Date.now() + 60000;
  for (const outcome of [{ kind: "ready", review, expiresAt }, { kind: "conflict", code: "CART_VERSION_CONFLICT", expiresAt }]) {
    monotonic = 100;
    const result = await runCheckoutReview(actorId, storeId, input, signal(), async () => {
      monotonic += 12000;
      return outcome;
    });
    assert.deepEqual(result, { kind: "unavailable" });
  }
});

test("checkout review presentation uses the existing earliest receipt lifetime for both ready and conflict", () => {
  const source = readFileSync(new URL("./checkout-review-form.tsx", import.meta.url), "utf8");
  assert.match(source, /createCartDisplayLifetime\(foreground,/);
  assert.match(source, /verifyAddressSession\(controller\.signal, actorId, familyId\)/);
  assert.match(source, /entry\.admitExpiry\(Date\.parse\(session\.sessionExpiresAt\)\)/);
  assert.match(source, /\(read\.kind === "ready" \|\| read\.kind === "conflict"\) && !entry\.admitExpiry\(read\.expiresAt\)/);
  assert.doesNotMatch(source, /expiry = setTimeout/);
});

test("verified review outcomes shorten the shared presentation lifetime and cannot renew a successor", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  for (const outcome of [{ kind: "ready", review }, { kind: "conflict", code: "CART_VERSION_CONFLICT" }]) {
    const scopes = [], concealed = [];
    const lifetime = createCartDisplayLifetime(() => true, entry => {
      scopes.push(entry);
      return () => concealed.push(entry);
    });
    try {
      lifetime.sync();
      const entry = scopes[0];
      const earliest = Date.now() + 1000;
      assert.equal(entry.admitExpiry(earliest + 3000), true);
      const receipt = await runCheckoutReview(actorId, storeId, input, new AbortController().signal,
        async () => ({ ...outcome, expiresAt: earliest }));
      assert.equal(receipt.kind, outcome.kind);
      assert.equal(entry.admitExpiry(receipt.expiresAt), true);
      assert.equal(entry.admitExpiry(earliest + 6000), true);
      t.mock.timers.tick(999);
      assert.equal(entry.isCurrent(), true);
      t.mock.timers.tick(1);
      assert.equal(entry.isCurrent(), false);
      assert.deepEqual(concealed, [entry]);
      assert.equal(scopes.length, 2);
      assert.equal(entry.admitExpiry(earliest + 10000), false);
      assert.equal(scopes[1].isCurrent(), true);
    } finally {
      lifetime.dispose();
    }
  }
});

test("checkout review admits full escaped recipient text without owner admission for invalid commands", async t => {
  const state = await owners(t);
  state.setStatus(409);
  state.setValue({ error: "CART_VERSION_CONFLICT" });
  const command = { ...input, recipientPurpose: "OTHER", fulfillmentMode: "PARTNER_CAPTAIN",
    addressId: "addr-" + "1".repeat(32), expectedAddressVersion: 2,
    recipientName: "\u{1f600}".repeat(100), recipientPhone: "+967700000001",
    deliveryInstructions: "\u{1f600}".repeat(300),
  };
  const raw = JSON.stringify(command).replaceAll("\u{1f600}", "\\ud83d\\ude00");
  assert.ok(Buffer.byteLength(raw) > 4096);
  const send = body => POST(new Request(request(), { body }));
  assert.equal((await send(raw)).status, 409);
  assert.deepEqual(state.calls[0], command);
  assert.equal((await send(raw.padEnd(8192, " "))).status, 409);
  for (const invalid of [raw.padEnd(8193, " "), raw.replace('"recipientName":"', '"recipientName":"a'), raw.replace("\\ud83d\\ude00", "\\ud800")]) {
    assert.equal((await send(invalid)).status, 400);
  }
  assert.equal(state.calls.length, 2);
});

test("direct checkout review preserves the initiating family, exact conflicts and owner-only routing", async t => {
  const identity = "http://identity.bthwani.localhost:3211";
  const dsh = "http://dsh.bthwani.localhost:3212";
  const family = "12345678-1234-4234-8234-123456789abc";
  const replacement = "12345678-1234-4234-8234-123456789abd";
  const grant = Buffer.alloc(68, 7).toString("base64url");
  const prior = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://customer.bthwani.localhost:8081" } });
  t.after(() => prior ? Object.defineProperty(globalThis, "location", prior) : Reflect.deleteProperty(globalThis, "location"));
  const verified = session();
  const expiresAt = Date.parse(verified.sessionExpiresAt);
  let current = family, changed = false, status = 200, body = review;
  let dispatches = 0, refreshes = 0, observations = 0;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.ok(!url.startsWith("/api/"), "direct review used application relay");
    if (url === identity + "/v1/browser/sessions/current") {
      observations++;
      return json({ enabled: true, session: verified, familyId: current, renewalRequired: current === replacement });
    }
    if (url === identity + "/v1/browser/sessions/refresh") {
      refreshes++;
      return json({ enabled: true, session: verified, familyId: current, renewalRequired: false });
    }
    if (url === identity + "/v1/browser/sessions/owner-grant") {
      assert.equal(init.headers["X-Session-Context"], "customer:" + actorId + ":" + family);
      assert.equal(init.headers["X-Bthwani-Owner-Operation"], "reviewCurrentCustomerCheckout");
      return json({ grant, expiresAt: new Date(Date.now() + 15000).toISOString() });
    }
    assert.equal(url, dsh + "/v1/carts/store-a/checkout-review");
    assert.equal(init.credentials, "omit");
    assert.equal(new Headers(init.headers).get("Authorization"), "Bearer " + grant);
    assert.deepEqual(JSON.parse(init.body), input);
    dispatches++;
    if (changed) current = replacement;
    return json(body, status);
  });
  const read = () => readCheckoutReview(actorId, storeId, input, signal(), family);
  assert.deepEqual(await read(), { kind: "ready", review, expiresAt });
  assert.equal(observations, 3, "the SDK performs the only observation after the DSH receipt");
  status = 409; body = { error: "CART_VERSION_CONFLICT" };
  assert.deepEqual(await read(), { kind: "conflict", code: "CART_VERSION_CONFLICT", expiresAt });
  assert.deepEqual(await readCheckoutReview(actorId, storeId, input, signal()), { kind: "signed-out" });
  current = replacement;
  assert.deepEqual(await read(), { kind: "signed-out" });
  assert.equal(dispatches, 2);
  current = family; changed = true;
  assert.deepEqual(await read(), { kind: "signed-out" });
  assert.equal(dispatches, 3);
  assert.equal(refreshes, 0);
});

test("checkout review uses the DSH owner and discards a response after family replacement", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://customer.bthwani.localhost:8081" } });
  t.after(() => previous ? Object.defineProperty(globalThis, "location", previous) : Reflect.deleteProperty(globalThis, "location"));
  const identity = "http://identity.bthwani.localhost:3211/v1/browser/sessions/";
  const owner = "http://dsh.bthwani.localhost:3212/v1/carts/store-a/checkout-review";
  const familyId = "12345678-1234-4234-8234-123456789abc";
  const replacement = "12345678-1234-4234-8234-123456789abd";
  const grant = Buffer.alloc(68, 7).toString("base64url");
  const principal = session();
  let current = familyId;
  let exchange = "ready";
  let reviews = 0;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === identity + "current") {
      assert.equal(init.credentials, "include");
      return json({ enabled: true, renewalRequired: false, session: principal, familyId: current });
    }
    if (url === identity + "owner-grant") {
      assert.equal(init.headers["X-Session-Context"], "customer:" + actorId + ":" + familyId);
      assert.equal(init.headers["X-Bthwani-Owner-Operation"], "reviewCurrentCustomerCheckout");
      return json({ grant, expiresAt: new Date(Date.now() + 15000).toISOString() });
    }
    assert.equal(url, owner);
    assert.equal(init.method, "POST");
    assert.equal(init.credentials, "omit");
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.Authorization, "Bearer " + grant);
    assert.deepEqual(JSON.parse(init.body), input);
    reviews++;
    if (exchange === "replace") current = replacement;
    return exchange === "conflict" ? json({ error: "CART_VERSION_CONFLICT" }, 409) : json(review);
  });
  assert.equal((await readCheckoutReview(actorId, storeId, input, signal())).kind, "signed-out");
  assert.equal(reviews, 0);
  assert.equal((await readCheckoutReview(actorId, storeId, input, signal(), familyId)).kind, "ready");
  exchange = "conflict";
  const conflict = await readCheckoutReview(actorId, storeId, input, signal(), familyId);
  assert.equal(conflict.kind, "conflict");
  assert.equal(conflict.code, "CART_VERSION_CONFLICT");
  assert.ok(conflict.expiresAt > Date.now());
  exchange = "replace";
  assert.equal((await readCheckoutReview(actorId, storeId, input, signal(), familyId)).kind, "signed-out");
  assert.equal((await readCheckoutReview(actorId, storeId, input, signal(), familyId)).kind, "signed-out");
  assert.equal(reviews, 3);
});
