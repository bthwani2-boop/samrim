import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { identityOperations } from "@bthwani/identity";
import { GET as historyRoute } from "../../../app/api/customer-auth/wallet-transactions+api.ts";
import { GET as balanceRoute } from "../../../app/api/customer-auth/wallet+api.ts";
import { customerCookieName } from "../access/customer-session-cookie.ts";
import { readVerifiedWallet, readVerifiedWalletTransactions } from "./wallet-read.web.ts";

const token = Buffer.alloc(32, 7).toString("base64url");
const browser = "http://localhost:18101";
const balancePath = "/api/customer-auth/wallet";
const historyPath = "/api/customer-auth/wallet-transactions";
const actorId = "synthetic-customer";
const session = () => ({ actorId, role: "customer", sessionExpiresAt: new Date(Date.now() + 600000).toISOString() });
const balance = { actorId, currency: "YER", balanceYer: "9007199254740993", availableYer: "9007199254740993" };
const history = { actorId, currency: "YER", items: [], hasMore: false, nextCursor: null };
const cursor = Buffer.from("2026-11-20T00:00:00Z|funding-001").toString("base64url");
const signal = () => AbortSignal.timeout(3000);
const admit = async () => ({ enabled: true, session: session() });

function request(path = balancePath, overrides = {}) {
  return new Request(browser + path, { headers: {
    Host: new URL(browser).host, "Sec-Fetch-Site": "same-origin",
    Cookie: customerCookieName + "=" + token, ...overrides,
  } });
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
  let revoked = false;
  let revokeOnRead = false;
  const identityCalls = [];
  const walletCalls = [];
  const identityOrigin = await listen(t, (req, res) => {
    identityCalls.push([req.method, req.url, req.headers.authorization]);
    assert.equal(req.url, identityOperations.getVerifiedIdentitySession.path);
    if (revoked || req.headers.authorization !== "Bearer " + token) return json(res, 401, { error: "UNAUTHORIZED" });
    return json(res, 200, identity);
  });
  const walletOrigin = await listen(t, (req, res) => {
    walletCalls.push([req.method, req.url, req.headers.authorization]);
    if (req.headers.authorization !== "Bearer " + token) return json(res, 401, { error: "UNAUTHORIZED" });
    if (revokeOnRead) revoked = true;
    if (req.url.startsWith("/v1/wallets/me/transactions")) return json(res, 200, history);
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
    wrongRole: () => { identity = { ...session(), role: "merchant" }; },
    wrongActor: () => { value = { ...balance, actorId: "other-customer" }; },
    revokeOnRead: () => { revokeOnRead = true; },
  };
}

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
  assert.equal((await balanceRoute(request(balancePath, { Cookie: customerCookieName + "=invalid" }))).status, 400);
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
  assert.equal((await balanceRoute(request())).status, 401);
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
      assert.equal(init.headers, undefined);
      return url.startsWith(historyPath) ? historyRoute(request(url)) : balanceRoute(request(url));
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
