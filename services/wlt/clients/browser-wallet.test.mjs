import assert from "node:assert/strict";
import { test } from "node:test";
import { createBrowserWallet } from "./browser-wallet.ts";
import { createBrowserFinanceAgreement, createBrowserMerchantAgreement } from "./isolated-agreement-command.ts";
import { readBrowserOwner } from "./transport.ts";

const identity = "http://identity.bthwani.localhost:3211";
const wallet = "http://wlt.bthwani.localhost:3213";
const familyId = "12345678-1234-4234-8234-123456789abc";
const replaced = "12345678-1234-4234-8234-123456789abd";
const actorId = "actor-a";
const checkoutId = "checkout-0001";
const grant = Buffer.alloc(68, 7).toString("base64url");
const native = Buffer.alloc(32, 8).toString("base64url");
const signal = () => new AbortController().signal;
const json = (value, status = 200, headers = {}) => Response.json(value, { status, headers: { "Cache-Control": "no-store", ...headers } });

for (const role of ["customer", "captain"]) {
  test("browser wallet uses exact scoped operation for " + role + " and rejects replaced family", async t => {
    const old = Object.getOwnPropertyDescriptor(globalThis, "location");
    Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://" + role + ".bthwani.localhost:" + (role === "customer" ? "8081" : "8083") } });
    t.after(() => old ? Object.defineProperty(globalThis, "location", old) : Reflect.deleteProperty(globalThis, "location"));
    const session = { actorId, role, sessionExpiresAt: new Date(Date.now() + 60000).toISOString(), familyId };
    const balance = role === "customer"
      ? { actorId, currency: "YER", balanceYer: "9007199254740993", availableYer: "9007199254740992" }
      : { actorId, currency: "YER", postedPersonalFundingYer: "9007199254740993" };
    const path = role === "customer" ? "/v1/wallets/me" : "/v1/captains/me/personal-funding";
    const page = { actorId, currency: "YER", items: [], hasMore: false, nextCursor: null };
    const allocation = { actorId, checkoutId, allocation: null };
    let current = familyId, mode = "valid", renew = false, enabled = true;
    const start = Date.now();
    let now = 0, wallOffset = 0;
    t.mock.method(performance, "now", () => now);
    t.mock.method(Date, "now", () => start + now + wallOffset);
    const operations = [], routes = [];
    t.mock.method(globalThis, "fetch", async (url, init) => {
      const address = String(url);
      if (address === identity + "/v1/browser/sessions/current") {
        assert.equal(init.credentials, "include");
        return json({ enabled, renewalRequired: renew, session: enabled ? { actorId, role, sessionExpiresAt: session.sessionExpiresAt } : null, familyId: enabled ? current : null });
      }
      if (address === identity + "/v1/browser/sessions/owner-grant") {
        operations.push(init.headers["X-Bthwani-Owner-Operation"]);
        assert.equal(init.headers["X-Session-Context"], role + ":" + actorId + ":" + familyId);
        if (mode === "deadline") now += 7000;
        return json({ grant, expiresAt: new Date(Date.now() + (mode === "elapsed-grant" ? 1000 : 15000)).toISOString() });
      }
      assert.equal(init.credentials, "omit");
      assert.equal(init.headers.Authorization, "Bearer " + grant);
      assert.equal(init.method, "GET");
      assert.equal(init.body, undefined);
      routes.push(address);
      if (mode === "replaced") current = replaced;
      if (mode === "renew") renew = true;
      if (mode === "disabled") enabled = false;
      if (mode === "deadline") now += 6000;
      if (mode === "elapsed-grant") { now += 1000; wallOffset = -1000; }
      if (mode === "denied") return json({ error: "UNAUTHORIZED" }, 401, { "WWW-Authenticate": 'Bearer realm="wlt"' });
      if (address === wallet + path + "/transactions") return json(page);
      if (address === wallet + "/v1/wallets/me/order-payment-allocations/" + checkoutId) return json(allocation);
      assert.equal(address, wallet + path);
      return json(mode === "foreign" ? { ...balance, actorId: "actor-b" } : balance);
    });
    const owner = createBrowserWallet(identity, wallet, session);
    const read = () => role === "customer" ? owner.customerBalance(signal()) : owner.captainFunding(signal());
    assert.deepEqual((await read()).value, balance);
    assert.deepEqual((await owner.history(signal())).value, page);
    if (role === "customer") assert.deepEqual((await owner.customerAllocation(signal(), checkoutId)).value, allocation);
    else assert.throws(() => owner.customerAllocation(signal(), checkoutId), { status: 403 });
    assert.throws(() => owner.history(signal(), "bad"), { status: 400 });
    assert.throws(() => role === "customer" ? owner.captainFunding(signal()) : owner.customerBalance(signal()), { status: 403 });
    assert.deepEqual(operations, role === "customer" ? ["getCurrentCustomerWalletBalance", "listCurrentCustomerWalletTransactions", "getCurrentCustomerOrderPaymentAllocation"] : ["getCurrentCaptainPersonalFundingBalance", "listCurrentCaptainPersonalFundingTransactions"]);
    mode = "disabled";
    await assert.rejects(read(), { name: "IdentityClientError", status: 503, code: "OWNER_UNAVAILABLE" });
    enabled = true;
    mode = "deadline";
    await assert.rejects(read(), { name: "AbortError" });
    // Time continues across operations; a real monotonic clock cannot reset.
    mode = "elapsed-grant";
    await assert.rejects(read(), { status: 503 });
    wallOffset = 0;
    mode = "renew";
    await assert.rejects(read(), { name: "IdentityClientError", status: 401, code: "UNAUTHORIZED" });
    renew = false;
    mode = "foreign";
    await assert.rejects(read(), { status: 502 });
    mode = "denied";
    await assert.rejects(read(), { name: "WltReadError", status: 401 });
    mode = "replaced";
    await assert.rejects(read(), { code: "SESSION_CONTEXT_CHANGED" });
    const count = routes.length;
    await assert.rejects(read(), { code: "SESSION_CONTEXT_CHANGED" });
    assert.equal(routes.length, count);
  });
}

test("financial browser transport rejects native bearer, foreign destination and foreign role route before dispatch", async t => {
  const old = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://customer.bthwani.localhost:8081" } });
  t.after(() => old ? Object.defineProperty(globalThis, "location", old) : Reflect.deleteProperty(globalThis, "location"));
  t.mock.method(globalThis, "fetch", async () => assert.fail("invalid transport dispatched"));
  await assert.rejects(readBrowserOwner(wallet, native, "customer", "/v1/wallets/me", signal()), {status:401});
  await assert.rejects(readBrowserOwner("http://127.0.0.1:3213", grant, "customer", "/v1/wallets/me", signal()), {status:503});
  await assert.rejects(readBrowserOwner(wallet, grant, "customer", "/v1/captains/me/personal-funding", signal()), {status:403});
  await assert.rejects(readBrowserOwner(wallet, grant, "customer", "/v1/operators/stores/store-a/commercial-agreement", signal()), {status:403});
});

test("all WLT browser operations require one detached Identity family receipt", t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => assert.fail("invalid family dispatched"));
  for (const role of ["customer", "captain", "merchant", "operator"]) {
    const create = role === "merchant" ? createBrowserMerchantAgreement :
      role === "operator" ? createBrowserFinanceAgreement : createBrowserWallet;
    const valid = { actorId: role === "operator" ? "operator-a" : actorId, role, familyId,
      sessionExpiresAt: new Date(Date.now() + 60000).toISOString() };
    let accessed = 0;
    const accessor = { ...valid, get actorId() { accessed++; return valid.actorId; } };
    for (const invalid of [Object.create(valid), accessor, { ...valid, familyId: "invalid-family" },
      { ...valid, sessionExpiresAt: "not-an-instant" }, { ...valid, extra: true }]) {
      assert.throws(() => create(identity, wallet, invalid), { status: 401 }, role);
    }
    assert.equal(accessed, 0, role);
    assert.doesNotThrow(() => create(identity, wallet, valid));
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("browser financial access retires its original operation after grant admission", async t => {
  const { createBrowserFinancialAccess } = await import("./browser-financial-access.ts");
  const old = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://customer.bthwani.localhost:8081" } });
  t.after(() => old ? Object.defineProperty(globalThis, "location", old) : Reflect.deleteProperty(globalThis, "location"));
  let now = 100;
  const start = Date.now();
  t.mock.method(performance, "now", () => now);
  t.mock.method(Date, "now", () => start);
  const session = { actorId, role: "customer", sessionExpiresAt: new Date(start + 60000).toISOString(), familyId };
  let grants = 0;
  t.mock.method(globalThis, "fetch", async url => {
    if (String(url) === identity + "/v1/browser/sessions/current") {
      return json({ enabled: true, renewalRequired: false, session: { actorId, role: "customer", sessionExpiresAt: session.sessionExpiresAt }, familyId });
    }
    if (String(url) === identity + "/v1/browser/sessions/owner-grant") {
      grants++;
      return json({ grant, expiresAt: new Date(start + 15000).toISOString() });
    }
    assert.fail("unexpected owner request");
  });
  const owner = createBrowserFinancialAccess(identity, wallet, session, ["customer"]);
  let reached = 0;
  await assert.rejects(owner.execute("getCurrentCustomerWalletBalance", signal(), async (_grant, _signal, dispatch) => {
    reached++;
    now = 90;
    dispatch();
    assert.fail("regressed operation dispatched");
  }), { name: "AbortError" });
  assert.equal(grants, 1);
  assert.equal(reached, 1);
});
