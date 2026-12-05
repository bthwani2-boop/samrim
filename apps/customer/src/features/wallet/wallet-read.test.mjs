import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { identityOperations } from "@bthwani/identity";
import { GET as paymentRoute } from "../../../app/api/customer-auth/wallet-order-payment+api.ts";
import { GET as historyRoute } from "../../../app/api/customer-auth/wallet-transactions+api.ts";
import { GET as balanceRoute } from "../../../app/api/customer-auth/wallet+api.ts";
import { customerCookieName } from "../access/customer-session-cookie.ts";
import { readOrderPayment, readVerifiedWallet, readVerifiedWalletTransactions } from "./wallet-read.web.ts";
import { readNativeFinance, runWalletRead } from "./wallet-read-lifetime.ts";

const cookieOwner = () => process.env.BTHWANI_ISOLATED_IDENTITY_ORIGIN ?? "http://127.0.0.1:18102";
const token = Buffer.alloc(32, 7).toString("base64url");
const browser = "http://localhost:18101";
const balancePath = "/api/customer-auth/wallet";
const historyPath = "/api/customer-auth/wallet-transactions";
const checkoutId = "checkout-00000000000000000000000000000001";
const paymentPath = `/api/customer-auth/wallet-order-payment?storeId=store-a&checkoutId=${checkoutId}`;
const actorId = "synthetic-customer";
const session = () => ({ actorId, role: "customer", sessionExpiresAt: new Date(Date.now() + 600000).toISOString() });
const balance = { actorId, currency: "YER", balanceYer: "9007199254740993", availableYer: "9007199254740993" };
const history = { actorId, currency: "YER", items: [], hasMore: false, nextCursor: null };
const allocation = { storeId: "store-a", method: "MIXED", totalYer: "150", walletYer: "100", cashYer: "50", currency: "YER", state: "ALLOCATED" };
const payment = { actorId, checkoutId, allocation };
const cursor = Buffer.from("2026-11-20T00:00:00Z|funding-001").toString("base64url");
const signal = () => AbortSignal.timeout(3000);
const admit = async () => ({ enabled: true, session: session() });

function request(path = balancePath, overrides = {}) {
  const headers = new Headers({
    Host: new URL(browser).host, "Sec-Fetch-Site": "same-origin",
    Cookie: customerCookieName(cookieOwner()) + "=" + token + "|" + encodeURIComponent(cookieOwner()) + "|" + encodeURIComponent(actorId), "X-Customer-Context": encodeURIComponent(actorId),
  });
  for (const [name, value] of Object.entries(overrides)) headers.set(name, value);
  return new Request(browser + path, { headers });
}
async function listen(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  return "http://127.0.0.1:" + server.address().port;
}
function json(res, status, value) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(value));
}

async function owners(t) {
  let identity = session();
  let value = balance;
  let paymentValue = payment;
  let revoked = false;
  let revokeOnRead = false;
  let refusal = null;
  const identityCalls = [];
  const walletCalls = [];
  const identityOrigin = await listen(t, (req, res) => {
    identityCalls.push([req.method, req.url, req.headers.authorization]);
    assert.equal(req.url, identityOperations.getVerifiedIdentitySession.path);
    if (revoked || req.headers.authorization !== "Bearer " + token) {
      res.setHeader("WWW-Authenticate", 'Bearer realm="identity"');
      return json(res, 401, { error: "UNAUTHORIZED" });
    }
    return json(res, 200, identity);
  });
  const walletOrigin = await listen(t, (req, res) => {
    walletCalls.push([req.method, req.url, req.headers.authorization]);
    if (req.headers.authorization !== "Bearer " + token) return json(res, 401, { error: "UNAUTHORIZED" });
    if (revokeOnRead) revoked = true;
    if (refusal) return json(res, refusal, { error: refusal === 401 ? "UNAUTHORIZED" : "FORBIDDEN" });
    if (req.url.startsWith("/v1/wallets/me/transactions")) return json(res, 200, history);
    if (req.url === `/v1/wallets/me/order-payment-allocations/${checkoutId}`) return json(res, 200, paymentValue);
    assert.equal(req.url, "/v1/wallets/me");
    return json(res, 200, value);
  });
  const config = {
    BTHWANI_ISOLATED_TEST_MODE: "true", BTHWANI_ISOLATED_CUSTOMER_WEB_ORIGIN: browser,
    BTHWANI_ISOLATED_IDENTITY_ORIGIN: identityOrigin, BTHWANI_ISOLATED_WLT_ORIGIN: walletOrigin,
  };
  const old = Object.fromEntries(Object.keys(config).map(k => [k, process.env[k]]));
  Object.assign(process.env, config);
  t.after(() => { for (const [k,v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  return { identityCalls, walletCalls, identityOrigin, walletOrigin,
    setPayment: value => { paymentValue = value; },
    wrongRole: () => { identity = { ...session(), role: "merchant" }; },
    wrongActor: () => { value = { ...balance, actorId: "other-customer" }; },
    revokeOnRead: () => { revokeOnRead = true; },
    refuse: status => { refusal = status; },
  };
}

test("checkout payment readback binds the actor, Store and exact checkout before disclosure", async t => {
  const f = await owners(t);
  for (const path of [`${paymentPath}&storeId=store-b`, paymentPath.replace("store-a", "%73tore-a"), paymentPath.replace(checkoutId, "invalid")]) {
    assert.equal((await paymentRoute(request(path))).status, 400);
  }
  assert.equal((await paymentRoute(request(paymentPath, { "X-Customer-Context": "other" }))).status, 403);
  assert.deepEqual(f.walletCalls, []);

  const read = await paymentRoute(request(paymentPath));
  assert.equal(read.status, 200);
  assert.equal(read.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await read.json(), payment);
  assert.deepEqual(f.walletCalls, [["GET", `/v1/wallets/me/order-payment-allocations/${checkoutId}`, `Bearer ${token}`]]);

  f.setPayment({ ...payment, allocation: null });
  assert.deepEqual(await (await paymentRoute(request(paymentPath))).json(), { ...payment, allocation: null });
  f.setPayment({ ...payment, allocation: { ...allocation, storeId: "store-other" } });
  assert.equal((await paymentRoute(request(paymentPath))).status, 503);
  f.setPayment({ ...payment, checkoutId: "checkout-00000000000000000000000000000002" });
  assert.equal((await paymentRoute(request(paymentPath))).status, 503);
  f.setPayment(payment);
  f.revokeOnRead();
  const revoked = await paymentRoute(request(paymentPath));
  assert.equal(revoked.status, 401);
  assert.deepEqual(await revoked.json(), { error: "UNAUTHORIZED" });
});

test("browser readback sends the verified scope and conceals an allocation after actor change", async t => {
  const previousLocks = Object.getOwnPropertyDescriptor(navigator, "locks");
  Object.defineProperty(navigator, "locks", { configurable: true, value: { request: async (_name, _options, run) => run() } });
  t.after(() => {
    if (previousLocks) Object.defineProperty(navigator, "locks", previousLocks);
    else Reflect.deleteProperty(navigator, "locks");
  });
  let owner = payment;
  let reads = 0;
  let switched = false;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === paymentPath) {
      assert.equal(init.method, "GET");
      assert.equal(init.headers["X-Customer-Context"], actorId);
      reads++;
      return Response.json(owner, { headers: { "Cache-Control": "no-store" } });
    }
    assert.equal(url, "/api/customer-auth");
    return Response.json({ enabled: true, renewalRequired: false, session: switched && reads > 2 ? { ...session(), actorId: "other" } : session() },
      { headers: { "Cache-Control": "no-store" } });
  });
  assert.equal((await readOrderPayment(actorId, "store-a", checkoutId, signal())).kind, "ready");
  owner = { ...payment, allocation: { ...allocation, storeId: "store-other" } };
  assert.deepEqual(await readOrderPayment(actorId, "store-a", checkoutId, signal()), { kind: "unavailable" });
  owner = payment;
  switched = true;
  assert.deepEqual(await readOrderPayment(actorId, "store-a", checkoutId, signal()), { kind: "signed-out" });
});

test("WLT returns independent child readbacks and rejects a multi-store parent identifier", async t => {
  const previousLocks = Object.getOwnPropertyDescriptor(navigator, "locks");
  Object.defineProperty(navigator, "locks", { configurable: true, value: { request: async (_name, _options, run) => run() } });
  t.after(() => {
    if (previousLocks) Object.defineProperty(navigator, "locks", previousLocks);
    else Reflect.deleteProperty(navigator, "locks");
  });
  const siblingId = "checkout-00000000000000000000000000000002";
  const parentId = "multi-checkout-00000000000000000000000000000003";
  const siblingPath = `/api/customer-auth/wallet-order-payment?storeId=store-b&checkoutId=${siblingId}`;
  const calls = [];
  const jsonResponse = value => Response.json(value, { headers: { "Cache-Control": "no-store" } });
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === "/api/customer-auth") return jsonResponse({ enabled: true, renewalRequired: false, session: session() });
    calls.push(url);
    assert.equal(init.method, "GET");
    assert.equal(init.headers["X-Customer-Context"], actorId);
    if (url === paymentPath) return jsonResponse(payment);
    assert.equal(url, siblingPath);
    return jsonResponse({ actorId, checkoutId: siblingId, allocation: null });
  });
  const first = await readOrderPayment(actorId, "store-a", checkoutId, signal());
  const sibling = await readOrderPayment(actorId, "store-b", siblingId, signal());
  assert.deepEqual(first.value, payment);
  assert.deepEqual(sibling.value, { actorId, checkoutId: siblingId, allocation: null });
  assert.deepEqual(await readOrderPayment(actorId, "store-b", parentId, signal()), { kind: "unavailable" });
  assert.deepEqual(calls, [paymentPath, siblingPath]);
});

test("wallet BFF rejects stale or missing actor expectation before financial dispatch", async t => {
  const f = await owners(t);
  for (const [route, path] of [[balanceRoute, balancePath], [historyRoute, historyPath]]) {
    const stale = await route(request(path, { "X-Customer-Context": "different-customer" }));
    assert.equal(stale.status, 403);
    assert.deepEqual(await stale.json(), { error: "FORBIDDEN" });
    for (const context of ["", "%73ynthetic-customer", "synthetic-customer, other"]) {
      assert.equal((await route(request(path, { "X-Customer-Context": context }))).status, 400);
    }
    const missing = request(path);
    missing.headers.delete("X-Customer-Context");
    assert.equal((await route(missing)).status, 400);
  }
  assert.equal(f.walletCalls.length, 0);
});

test("browser wallet sends the actor expectation on both paths when cookies change", async t => {
  const f = await owners(t);
  const fetch = globalThis.fetch;
  const observed = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (typeof url !== "string" || !url.startsWith("/api/customer-auth/")) return fetch(url, init);
    observed.push(new Headers(init.headers).get("X-Customer-Context"));
    const incoming = request(url, Object.fromEntries(new Headers(init.headers)));
    return url.startsWith(historyPath) ? historyRoute(incoming) : balanceRoute(incoming);
  });
  const previous = async () => ({ enabled: true, session: { ...session(), actorId: "previous-customer" } });
  assert.deepEqual(await readVerifiedWallet(previous, signal()), { kind: "unavailable" });
  assert.deepEqual(await readVerifiedWalletTransactions(previous, signal(), cursor), { kind: "unavailable" });
  assert.deepEqual(observed, ["previous-customer", "previous-customer"]);
  assert.equal(f.walletCalls.length, 0);
});
test("wallet routes preserve exact int64 and canonical cursor over real isolated HTTP", async t => {
  const f = await owners(t);
  const response = await balanceRoute(request());
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.equal(response.headers.get("Set-Cookie"), null);
  assert.deepEqual(await response.json(), balance);
  const page = await historyRoute(request(historyPath + "?cursor=" + cursor));
  assert.equal(page.status, 200);
  assert.deepEqual(await page.json(), history);
  assert.deepEqual(f.walletCalls, [
    ["GET", "/v1/wallets/me", "Bearer " + token],
    ["GET", "/v1/wallets/me/transactions?cursor=" + cursor, "Bearer " + token],
  ]);
  assert.equal(f.identityCalls.length, 4);
});

test("wallet routes reject foreign requests, missing cookies and invalid query before owner dispatch", async t => {
  const f = await owners(t);
  for (const headers of [
    { Host: "foreign.invalid" }, { "Sec-Fetch-Site": "cross-site" }, { Origin: "http://foreign.invalid" },
    { Authorization: "Bearer caller" }, { "X-Actor-Id": "other" }, { "X-Forwarded-Host": "foreign.invalid" },
  ]) assert.equal((await balanceRoute(request(balancePath, headers))).status, 403);
  assert.equal((await balanceRoute(request(balancePath, { Cookie: "" }))).status, 401);
  assert.equal((await balanceRoute(request(balancePath, { Cookie: customerCookieName(cookieOwner()) + "=invalid" }))).status, 400);
  for (const query of ["?cursor=x", "?other=x", "?cursor=" + cursor + "&cursor=" + cursor]) {
    assert.equal((await historyRoute(request(historyPath + query))).status, 400);
  }
  process.env.BTHWANI_ISOLATED_WLT_ORIGIN = f.identityOrigin;
  assert.equal((await balanceRoute(request())).status, 503);
  process.env.BTHWANI_ISOLATED_WLT_ORIGIN = "http://127.0.0.1:" + new URL(browser).port;
  assert.equal((await balanceRoute(request())).status, 503);
  process.env.BTHWANI_ISOLATED_WLT_ORIGIN = "http://127.0.0.1:99999";
  assert.equal((await balanceRoute(request())).status, 503);
  assert.equal(f.identityCalls.length, 0);
  assert.equal(f.walletCalls.length, 0);
});

test("wallet owner actor mismatch and revocation after read never expose data", async t => {
  const f = await owners(t);
  f.wrongActor();
  assert.equal((await balanceRoute(request())).status, 503);
  f.revokeOnRead();
  const response = await historyRoute(request(historyPath));
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "UNAUTHORIZED" });
  assert.equal(f.walletCalls.length, 2);
});

test("wrong Identity role and malformed canonical cursor cannot dispatch to WLT", async t => {
  const f = await owners(t);
  const bad = Buffer.from("2026-02-30T00:00:00Z|funding-001").toString("base64url");
  assert.equal((await historyRoute(request(historyPath + "?cursor=" + bad))).status, 400);
  f.wrongRole();
  assert.equal((await balanceRoute(request())).status, 403);
  assert.equal(f.walletCalls.length, 0);
});

test("browser reader verifies same actor before and after real synthetic owner exchange", async t => {
  const f = await owners(t);
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (typeof url === "string" && url.startsWith("/api/customer-auth/")) {
      assert.equal(init.credentials, "same-origin");
      assert.equal(init.redirect, "error");
      assert.equal(init.cache, "no-store");
      assert.equal(new Headers(init.headers).get("X-Customer-Context"), encodeURIComponent(actorId));
      return url.startsWith(historyPath) ? historyRoute(request(url, Object.fromEntries(new Headers(init.headers)))) : balanceRoute(request(url, Object.fromEntries(new Headers(init.headers))));
    }
    return fetch(url, init);
  });
  const read = await readVerifiedWallet(admit, signal(), actorId);
  assert.equal(read.kind, "ready");
  assert.deepEqual(read.balance, balance);
  const page = await readVerifiedWalletTransactions(admit, signal(), cursor, actorId);
  assert.equal(page.kind, "ready");
  assert.deepEqual(page.history, history);
  let calls = 0;
  const changed = async () => ({ enabled: true, session: { ...session(), actorId: calls++ ? "other" : actorId } });
  assert.equal((await readVerifiedWallet(changed, signal())).kind, "signed-out");
  assert.equal(f.walletCalls.length, 3);
});

test("browser cancellation cannot publish or dispatch after noncooperative admission", async t => {
  let release;
  const stalled = new Promise(resolve => { release = resolve; });
  const fetch = t.mock.method(globalThis, "fetch", async () => assert.fail("detached request dispatched"));
  const abort = new AbortController();
  const pending = readVerifiedWallet(() => stalled, abort.signal);
  abort.abort();
  await assert.rejects(pending, { name: "AbortError" });
  release(await admit());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fetch.mock.callCount(), 0);
});
test("no financial denial document alone establishes Identity session loss",  async t => {
  const cases = [
    ["401 HTML", 401, "text/html", "no-store", "<html>unavailable</html>", "unavailable"],
    ["contradictory code", 403, "application/json", "no-store", '{"error":"UNAUTHORIZED"}', "unavailable"],
    ["cacheable", 401, "application/json", "public", '{"error":"UNAUTHORIZED"}', "unavailable"],
    ["duplicate member", 401, "application/json", "no-store", '{"error":"FORBIDDEN","error":"UNAUTHORIZED"}', "unavailable"],
    ["extra member", 403, "application/json", "no-store", '{"error":"FORBIDDEN","extra":true}', "unavailable"],
    ["wrong charset", 401, "application/json; charset=latin1", "no-store", '{"error":"UNAUTHORIZED"}', "unavailable"],
    ["BOM", 401, "application/json", "no-store", '\ufeff{"error":"UNAUTHORIZED"}', "unavailable"],
    ["empty", 403, "application/json", "no-store", "", "unavailable"],
    ["canonical 401", 401, "application/json", "no-store", '{"error":"UNAUTHORIZED"}', "unavailable"],
    ["canonical 403", 403, "application/json; charset=UTF-8", "no-store", '{"error":"FORBIDDEN"}', "unavailable"],
  ];
  let current = cases[0];
  const seen = [];
  const origin = await listen(t, (req, res) => {
    seen.push(req.url);
    const [, status, media, cache, body] = current;
    res.writeHead(status, { "Content-Type": media, "Cache-Control": cache });
    res.end(body);
  });
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (url, init) => realFetch(origin + url, init));
  const mismatches = [];
  for (const entry of cases) {
    current = entry;
    for (const read of [readVerifiedWallet, readVerifiedWalletTransactions]) {
      const result = await read(admit, signal());
      if (result.kind !== entry[5]) mismatches.push([entry[0], read.name, result.kind, entry[5]]);
    }
  }
  assert.equal(seen.length, cases.length * 2);
  assert.deepEqual(mismatches, []);
});
test("browser financial reads require current local admission before any dispatch", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => assert.fail("inadmissible dispatch"));
  for (const [state, expected, actor] of [
    [{ enabled: false, session: null }, "unavailable", undefined],
    [{ enabled: true, session: null }, "signed-out", undefined],
    [{ enabled: true, session: { ...session(), role: "merchant" } }, "signed-out", undefined],
    [{ enabled: true, session: { ...session(), sessionExpiresAt: "2000-01-01T00:00:00Z" } }, "signed-out", undefined],
    [{ enabled: true, session: session() }, "signed-out", "different-customer"],
  ]) {
    assert.equal((await readVerifiedWallet(async () => state, signal(), actor)).kind, expected);
    assert.equal((await readVerifiedWalletTransactions(async () => state, signal(), cursor, actor)).kind, expected);
  }
  for (const invalid of [null, [cursor], "bad", cursor + " "]) {
    assert.equal((await readVerifiedWalletTransactions(admit, signal(), invalid)).kind, "unavailable");
  }
  const abort = AbortSignal.abort();
  await assert.rejects(readVerifiedWallet(admit, abort), { name: "AbortError" });
  await assert.rejects(readVerifiedWalletTransactions(admit, abort), { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), 0);
});

test("browser financial reads reject unavailable owners and changed admission without publishing values", async t => {
  const headers = { "Cache-Control": "no-store", "Content-Type": "application/json" };
  let response;
  t.mock.method(globalThis, "fetch", async () => response());
  for (const factory of [
    () => new Response(null, { status: 503, headers }),
    () => new Response(JSON.stringify(balance), { headers: { "Content-Type": "application/json" } }),
    () => new Response("{", { headers }),
    () => { throw new Error("network unavailable"); },
  ]) {
    response = factory;
    assert.deepEqual(await readVerifiedWallet(admit, signal()), { kind: "unavailable" });
  }
  response = () => new Response(JSON.stringify({ ...balance, actorId: "different-customer" }), { headers });
  assert.deepEqual(await readVerifiedWallet(admit, signal()), { kind: "unavailable" });
  response = () => new Response(JSON.stringify(balance), { headers });
  for (const [after, kind] of [
    [{ enabled: false, session: session() }, "unavailable"],
    [{ enabled: true, session: null }, "signed-out"],
    [{ enabled: true, session: { ...session(), sessionExpiresAt: "2000-01-01T00:00:00Z" } }, "signed-out"],
  ]) {
    let count = 0;
    assert.deepEqual(await readVerifiedWallet(async () => count++ ? after : admit(), signal()), { kind });
  }
  assert.equal((await readVerifiedWallet(admit, signal())).kind, "ready");
});

test("WLT denial does not establish Identity denial; retry the same verified customer", async t => {
  const f = await owners(t);
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (typeof url === "string" && url.startsWith("/api/customer-auth/")) {
      return url.startsWith(historyPath) ? historyRoute(request(url, Object.fromEntries(new Headers(init.headers)))) : balanceRoute(request(url, Object.fromEntries(new Headers(init.headers))));
    }
    return realFetch(url, init);
  });
  let admissions = 0;
  const current = async () => { admissions++; return admit(); };
  for (const status of [401, 403]) {
    f.refuse(status);
    assert.equal((await balanceRoute(request())).status, 503);
    assert.equal((await historyRoute(request(historyPath))).status, 503);
    for (const read of [readVerifiedWallet, readVerifiedWalletTransactions]) {
      assert.deepEqual(await read(current, signal()), { kind: "unavailable" });
    }
  }
  assert.equal(admissions, 8);
  f.refuse(null);
  assert.equal((await readVerifiedWallet(current, signal())).kind, "ready");
  assert.equal((await readVerifiedWalletTransactions(current, signal())).kind, "ready");
});

test("owner failure still rechecks Identity and does not expose another customer's data", async t => {
  let reply;
  t.mock.method(globalThis, "fetch", async () => reply());
  const headers = { "Cache-Control": "no-store", "Content-Type": "application/json" };
  for (const read of [readVerifiedWallet, readVerifiedWalletTransactions]) {
    const value = read === readVerifiedWallet ? balance : history;
    for (const make of [
      () => Response.json({ error: "UNAUTHORIZED" }, { status: 401, headers }),
      () => Response.json({ ...value, actorId: "other-customer" }, { headers }),
      () => { throw new Error("owner unavailable"); },
    ]) {
      reply = make;
      let checks = 0;
      assert.deepEqual(await read(async () => { checks++; return admit(); }, signal()), { kind: "unavailable" });
      assert.equal(checks, 2);
      checks = 0;
      assert.deepEqual(await read(async () => checks++ ? { enabled: true, session: null } : admit(), signal()), { kind: "signed-out" });
      assert.equal(checks, 2);
    }
  }
});

test("wallet browser ingress refuses noncanonical bodyless requests without owner dispatch", async t => {
  const f = await owners(t);
  const badQueries = [
    "?", "?&", "?cursor=" + cursor + "&", "?&cursor=" + cursor,
    "?%63ursor=" + cursor,
    "?cursor=%" + cursor.charCodeAt(0).toString(16).padStart(2, "0") + cursor.slice(1),
  ];
  const observed = [];
  for (const query of badQueries) {
    observed.push([query, (await historyRoute(request(historyPath + query))).status]);
  }
  for (const [route, path] of [[balanceRoute, balancePath], [historyRoute, historyPath]]) {
    for (const headers of [
      { "Content-Type": "application/json" },
      { "Content-Encoding": "identity" },
      { "Content-Encoding": "gzip" },
      { Trailer: "X-Result" },
      { "Content-Length": "00" },
      { "Transfer-Encoding": "chunked" },
    ]) {
      observed.push([path + " " + Object.keys(headers)[0] + "=" + Object.values(headers)[0],
        (await route(request(path, headers))).status]);
    }
  }
  assert.deepEqual(observed.filter(([, status]) => status !== 400), []);
  assert.equal(f.identityCalls.length, 0);
  assert.equal(f.walletCalls.length, 0);
  for (const [route, path] of [[balanceRoute, balancePath], [historyRoute, historyPath]]) {
    assert.equal((await route(request(path, { "Content-Length": "0" }))).status, 200);
  }
  assert.equal((await historyRoute(request(historyPath + "?cursor=" + cursor))).status, 200);
  assert.equal(f.identityCalls.length, 6);
  assert.equal(f.walletCalls.length, 3);
});

test("wallet browser reads reject elapsed budget even before a queued timeout runs", async t => {
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  let phase = "";
  let calls = 0;
  let dispatched = 0;
  let requestSignal;
  let value = balance;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    dispatched++;
    requestSignal = init.signal;
    if (phase === "headers") clock = 10000;
    return Response.json(value, { headers: { "Cache-Control": "no-store" } });
  });
  const failures = [];
  for (const read of [readVerifiedWallet, readVerifiedWalletTransactions]) {
    value = read === readVerifiedWallet ? balance : history;
    for (phase of ["before", "headers", "after"]) {
      clock = calls = dispatched = 0;
      requestSignal = undefined;
      const outcome = await read(async () => {
        calls++;
        if ((phase === "before" && calls === 1) || (phase === "after" && calls === 2)) clock = 10000;
        return admit();
      }, new AbortController().signal);
      if (outcome.kind !== "unavailable" || dispatched !== (phase === "before" ? 0 : 1) ||
          calls !== (phase === "after" ? 2 : 1) || (requestSignal && !requestSignal.aborted)) {
        failures.push([read.name, phase, outcome.kind, dispatched, calls, requestSignal?.aborted]);
      }
    }
    phase = "normal";
    clock = calls = dispatched = 0;
    const recovered = await read(async () => { calls++; return admit(); }, new AbortController().signal);
    assert.equal(recovered.kind, "ready");
    assert.equal(calls, 2);
    assert.equal(dispatched, 1);
  }
  assert.deepEqual(failures, []);
});

test("wallet browser timeout releases stalled work and rejects its late completion", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const deferred = () => {
    let resolve;
    const promise = new Promise(yes => { resolve = yes; });
    return { promise, resolve };
  };
  const settle = () => new Promise(resolve => setImmediate(resolve));
  let value = balance;
  let stalled;
  let captured;
  let dispatches = 0;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    dispatches++;
    captured = init.signal;
    if (stalled) return stalled.promise;
    return Response.json(value, { headers: { "Cache-Control": "no-store" } });
  });
  for (const read of [readVerifiedWallet, readVerifiedWalletTransactions]) {
    value = read === readVerifiedWallet ? balance : history;
    stalled = deferred();
    const previous = stalled;
    const caller = new AbortController();
    let admissions = 0;
    const admission = async () => { admissions++; return admit(); };
    const pending = read(admission, caller.signal);
    await settle();
    const oldSignal = captured;
    assert.ok(oldSignal);
    t.mock.timers.tick(10000);
    assert.deepEqual(await pending, { kind: "unavailable" });
    assert.equal(oldSignal.aborted, true);
    assert.equal(caller.signal.aborted, false);
    const count = dispatches;
    stalled = undefined;
    assert.equal((await read(admission, caller.signal)).kind, "ready");
    assert.equal(dispatches, count + 1);
    let discarded = false;
    const late = new Response(new ReadableStream({ cancel() { discarded = true; } }),
      { headers: { "Cache-Control": "no-store", "Content-Type": "application/json" } });
    previous.resolve(late);
    await settle();
    assert.equal(discarded, true);
    assert.equal(admissions, 3);
    assert.equal(captured.aborted, false);
  }
});

test("native financial read retires an uncooperative verification on caller abort", async () => {
  const controller = new AbortController();
  let release;
  let calls = 0;
  const stalled = new Promise(resolve => { release = resolve; });
  const ready = { kind: "ready", value: payment, expiresAt: Date.now() + 60000 };
  let result = "pending";
  const operation = readNativeFinance(async () => { calls++; return stalled; },
    controller.signal, async () => { throw new Error("unexpected owner dispatch"); }, actorId);
  const observed = operation.then(value => { result = value; }, error => { result = error; });
  try {
    controller.abort();
    await new Promise(setImmediate);
    assert.equal(result, controller.signal.reason);
  } finally {
    release(ready);
    await observed;
  }
  assert.equal(calls, 1);
});
test("native finance never dispatches after abort, including a delayed Identity callback", async () => {
  const controller = new AbortController();
  let release;
  let calls = 0;
  const waiting = new Promise(resolve => { release = resolve; });
  const run = readNativeFinance(async (lifetime, read) => {
    await waiting;
    assert.equal(lifetime.aborted, true);
    return { kind: "ready", value: await read(token, actorId), expiresAt: Date.now() + 60000 };
  }, controller.signal, async () => { calls++; return payment; }, actorId);
  controller.abort();
  await assert.rejects(run, { name: "AbortError" });
  release();
  await new Promise(setImmediate);
  assert.equal(calls, 0);
  await assert.rejects(readNativeFinance(async () => { calls++; return { kind: "unavailable" }; },
    controller.signal, async () => payment, actorId), { name: "AbortError" });
  assert.equal(calls, 0);
  const successor = await readNativeFinance(async (lifetime, read, actor) => {
    assert.equal(lifetime.aborted, false);
    assert.equal(actor, actorId);
    return { kind: "ready", value: await read(token, actorId), expiresAt: Date.now() + 60000 };
  }, new AbortController().signal, async (_bearer, lifetime, verifiedActor) => {
    assert.equal(verifiedActor, actorId);
    assert.equal(lifetime.aborted, false);
    return payment;
  }, actorId);
  assert.equal(successor.kind, "ready");
});

test("wallet read lifetime denies elapsed deadlines and expired or mismatched native receipts", async t => {
  const signal = new AbortController().signal;
  const ready = { kind: "ready", value: payment, expiresAt: Date.now() + 60000 };
  for (const expiresAt of [Date.now() - 1, Infinity, NaN]) {
    assert.deepEqual(await readNativeFinance(async () => ({ ...ready, expiresAt }),
      signal, async () => payment, actorId), { kind: "unavailable" });
  }
  assert.deepEqual(await readNativeFinance(async () => ({ ...ready, value: { ...payment, actorId: "foreign-customer" } }),
    signal, async () => payment, actorId), { kind: "unavailable" });
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  assert.deepEqual(await runWalletRead(signal, async () => {
    clock = 10_000;
    return ready;
  }), { kind: "unavailable" });
});

test("direct Web financial reads retain the initiating browser family and never use BFF", async t => {
  const identity = "http://identity.bthwani.localhost:3211";
  const wlt = "http://wlt.bthwani.localhost:3213";
  const first = "12345678-1234-4234-8234-123456789abc";
  const second = "12345678-1234-4234-8234-123456789abd";
  const grant = Buffer.alloc(68, 7).toString("base64url");
  const prior = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://customer.bthwani.localhost:8081" } });
  t.after(() => prior ? Object.defineProperty(globalThis, "location", prior) : Reflect.deleteProperty(globalThis, "location"));
  const admitted = session();
  let familyId = first, replaceOnRead = false, refusal = false, disableOnRead = false, disabled = false;
  const state = () => disabled ? { enabled: false, renewalRequired: false, session: null, familyId: null } : { enabled: true, renewalRequired: false, session: admitted, familyId };
  const admission = async () => ({ enabled: true, session: { ...admitted, familyId } });
  const calls = [], operations = [];
  let observations = 0;
  const reply = (value, status = 200) => Response.json(value, { status, headers: {
    "Cache-Control": "no-store", ...(status === 401 ? { "WWW-Authenticate": 'Bearer realm="wlt"' } : {}),
  } });
  t.mock.method(globalThis, "fetch", async (raw, init) => {
    const url = String(raw);
    if (url === identity + "/v1/browser/sessions/current") { observations++; return reply(state()); }
    if (url === identity + "/v1/browser/sessions/owner-grant") {
      operations.push(init.headers["X-Bthwani-Owner-Operation"]);
      assert.equal(init.headers["X-Session-Context"], "customer:" + actorId + ":" + first);
      return reply({ grant, expiresAt: new Date(Date.now() + 15000).toISOString() });
    }
    assert.ok(url.startsWith(wlt + "/v1/wallets/me"));
    assert.equal(init.credentials, "omit");
    assert.equal(init.headers.Authorization, "Bearer " + grant);
    calls.push(url);
    if (replaceOnRead) familyId = second;
    if (disableOnRead) disabled = true;
    if (refusal) return reply({ error: "UNAUTHORIZED" }, 401);
    return reply(url.includes("transactions") ? history : url.includes("order-payment-allocations") ? payment : balance);
  });
  const one = await readVerifiedWallet(admission, signal());
  assert.equal(one.kind, "ready");
  assert.equal(one.familyId, first);
  assert.deepEqual(one.balance, balance);
  assert.equal(observations, 3, "one renewal, one grant observation, one SDK settlement");
  const page = await readVerifiedWalletTransactions(admission, signal(), cursor, actorId, first);
  assert.equal(page.kind, "ready");
  assert.equal(page.familyId, first);
  assert.deepEqual(page.history, history);
  const allocationResult = await readOrderPayment(actorId, "store-a", checkoutId, signal(), first);
  assert.equal(allocationResult.kind, "ready");
  assert.deepEqual(allocationResult.value, payment);
  assert.deepEqual(operations, ["getCurrentCustomerWalletBalance", "listCurrentCustomerWalletTransactions", "getCurrentCustomerOrderPaymentAllocation"]);
  assert.deepEqual(calls, [wlt + "/v1/wallets/me", wlt + "/v1/wallets/me/transactions?cursor=" + cursor,
    wlt + "/v1/wallets/me/order-payment-allocations/" + checkoutId]);
  assert.equal(observations, 9);
  refusal = true;
  assert.deepEqual(await readVerifiedWallet(admission, signal(), actorId, first), { kind: "unavailable" });
  assert.equal(observations, 12, "WLT denial is not another Identity lookup or logout");
  refusal = false;
  disableOnRead = true;
  assert.deepEqual(await readVerifiedWallet(admission, signal(), actorId, first), { kind: "unavailable" });
  assert.equal(observations, 15);
  disableOnRead = false;
  disabled = false;
  replaceOnRead = true;
  assert.deepEqual(await readVerifiedWallet(admission, signal(), actorId, first), { kind: "signed-out" });
  const count = calls.length;
  assert.deepEqual(await readVerifiedWalletTransactions(admission, signal(), cursor, actorId, first), { kind: "signed-out" });
  assert.deepEqual(await readVerifiedWallet(admission, signal(), actorId), { kind: "signed-out" });
  assert.equal(calls.length, count);
});

test("stale Web financial reads never renew a replacement browser family", async t => {
  const { readCustomerAdmission } = await import("../access/customer-session-transport.web.ts");
  const identity = "http://identity.bthwani.localhost:3211";
  const first = "12345678-1234-4234-8234-123456789abc";
  const replacement = "12345678-1234-4234-8234-123456789abd";
  const prior = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://customer.bthwani.localhost:8081" } });
  t.after(() => prior ? Object.defineProperty(globalThis, "location", prior) : Reflect.deleteProperty(globalThis, "location"));
  const observed = session();
  let renewalRequired = true;
  const calls = [];
  t.mock.method(globalThis, "fetch", async (raw, init) => {
    const url = String(raw);
    calls.push([url, init.method]);
    if (url === identity + "/v1/browser/sessions/refresh") renewalRequired = false;
    assert.ok(url === identity + "/v1/browser/sessions/current" || url === identity + "/v1/browser/sessions/refresh");
    return Response.json({ enabled: true, session: observed, familyId: replacement, renewalRequired },
      { headers: { "Cache-Control": "no-store" } });
  });
  for (const read of [
    () => readVerifiedWallet(readCustomerAdmission, signal(), actorId, first),
    () => readVerifiedWalletTransactions(readCustomerAdmission, signal(), cursor, actorId, first),
    () => readOrderPayment(actorId, "store-a", checkoutId, signal(), first),
  ]) {
    renewalRequired = true;
    calls.length = 0;
    assert.deepEqual(await read(), { kind: "signed-out" });
    assert.deepEqual(calls, [[identity + "/v1/browser/sessions/current", "GET"]]);
  }
});

test("financial read settlement observes the initiating family without rotating its replacement", async t => {
  const { readCustomerAdmission } = await import("../access/customer-session-transport.web.ts");
  const identity = "http://identity.bthwani.localhost:3211";
  const wlt = "http://wlt.bthwani.localhost:3213";
  const first = "12345678-1234-4234-8234-123456789abc";
  const replacement = "12345678-1234-4234-8234-123456789abd";
  const prior = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://customer.bthwani.localhost:8081" } });
  t.after(() => prior ? Object.defineProperty(globalThis, "location", prior) : Reflect.deleteProperty(globalThis, "location"));
  const admitted = session();
  const grant = Buffer.alloc(68, 7).toString("base64url");
  const headers = { "Cache-Control": "no-store" };
  let familyId = first;
  let refreshes = 0, dispatches = 0;
  t.mock.method(globalThis, "fetch", async (raw, init) => {
    const url = String(raw);
    if (url === identity + "/v1/browser/sessions/refresh") {
      refreshes++;
      return Response.json({ enabled: true, session: admitted, familyId, renewalRequired: false }, { headers });
    }
    if (url === identity + "/v1/browser/sessions/current") {
      return Response.json({ enabled: true, session: admitted, familyId, renewalRequired: familyId === replacement }, { headers });
    }
    if (url === identity + "/v1/browser/sessions/owner-grant") {
      assert.equal(init.headers["X-Session-Context"], "customer:" + actorId + ":" + first);
      return Response.json({ grant, expiresAt: new Date(Date.now() + 15000).toISOString() }, { headers });
    }
    assert.ok(url.startsWith(wlt + "/v1/wallets/me"));
    assert.equal(init.credentials, "omit");
    dispatches++;
    familyId = replacement;
    return Response.json(url.includes("transactions") ? history : url.includes("order-payment-allocations") ? payment : balance, { headers });
  });
  for (const read of [
    () => readVerifiedWallet(readCustomerAdmission, signal(), actorId, first),
    () => readVerifiedWalletTransactions(readCustomerAdmission, signal(), cursor, actorId, first),
    () => readOrderPayment(actorId, "store-a", checkoutId, signal(), first),
  ]) {
    familyId = first;
    assert.deepEqual(await read(), { kind: "signed-out" });
  }
  assert.equal(dispatches, 3);
  assert.equal(refreshes, 0);
});
