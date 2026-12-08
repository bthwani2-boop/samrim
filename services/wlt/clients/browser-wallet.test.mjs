import assert from "node:assert/strict";
import { test } from "node:test";
import { createBrowserFinanceAgreement, createBrowserMerchantAgreement } from "./isolated-agreement-command.ts";
import { readBrowserOwner } from "./transport.ts";
import { createBrowserWallet } from "./wallet-read.ts";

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
      if (address === wallet + "/v1/captains/me/cod-coverage") return json(codCoverage);
      if (address === wallet + "/v1/captains/me/cod-holds/assign-0001") return json(codHold);
      assert.equal(address, wallet + path);
      return json(mode === "foreign" ? { ...balance, actorId: "actor-b" } : balance);
    });
    const owner = createBrowserWallet(identity, wallet, session);
    const codCoverage = { actorId: "actor-a", currency: "YER", postedPersonalFundingYer: "1000", activeCodHoldYer: "300", debitedCodYer: "200", availableCodCoverYer: "500" };
    const codHold = { actorId: "actor-a", assignmentId: "assign-0001", hold: { orderId: "order-0001", storeId: "store-a", relationshipRevision: 2, orderTotalYer: "999", cashYer: "300", currency: "YER", state: "HELD" } };
    const read = () => role === "customer" ? owner.customerBalance(signal()) : owner.captainFunding(signal());
    assert.deepEqual((await read()).value, balance);
    assert.deepEqual((await owner.history(signal())).value, page);
    if (role === "customer") {
      assert.deepEqual((await owner.customerAllocation(signal(), checkoutId)).value, allocation);
      assert.throws(() => owner.captainCodCoverage(signal()), { status: 403 });
      assert.throws(() => owner.captainCodHold(signal(), "assign-0001"), { status: 403 });
    } else {
      assert.throws(() => owner.customerAllocation(signal(), checkoutId), { status: 403 });
      assert.deepEqual((await owner.captainCodCoverage(signal())).value, codCoverage);
      assert.deepEqual((await owner.captainCodHold(signal(), "assign-0001")).value, codHold);
    }
    assert.throws(() => owner.history(signal(), "bad"), { status: 400 });
    assert.throws(() => role === "customer" ? owner.captainFunding(signal()) : owner.customerBalance(signal()), { status: 403 });
    assert.deepEqual(operations, role === "customer"
      ? ["getCurrentCustomerWalletBalance", "listCurrentCustomerWalletTransactions", "getCurrentCustomerOrderPaymentAllocation"]
      : ["getCurrentCaptainPersonalFundingBalance", "listCurrentCaptainPersonalFundingTransactions", "getCurrentCaptainCodCoverage", "getCurrentCaptainCodHold"]);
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
  await assert.rejects(readBrowserOwner(wallet, native, "customer", "/v1/wallets/me", signal(), value => value), {status:401});
  await assert.rejects(readBrowserOwner("http://127.0.0.1:3213", grant, "customer", "/v1/wallets/me", signal(), value => value), {status:503});
  await assert.rejects(readBrowserOwner(wallet, grant, "customer", "/v1/captains/me/personal-funding", signal(), value => value), {status:403});
  await assert.rejects(readBrowserOwner(wallet, grant, "customer", "/v1/operators/stores/store-a/commercial-agreement", signal(), value => value), {status:403});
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

test("Native and Web wallet reads share the five exact actor and resource-bound operation projections", async t => {
  for (const role of ["customer", "captain"]) {
    await t.test(role, async t => {
      const sdk = await import("./wallet-read.ts");
      const old = Object.getOwnPropertyDescriptor(globalThis, "location");
      Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://" + role + ".bthwani.localhost:" + (role === "customer" ? "8081" : "8083") } });
      t.after(() => old ? Object.defineProperty(globalThis, "location", old) : Reflect.deleteProperty(globalThis, "location"));
      const session = { actorId, role, familyId, sessionExpiresAt: new Date(Date.now() + 60000).toISOString() };
      const browser = createBrowserWallet(identity, wallet, session);
      const host = "http://127.0.0.1:3213";
      const path = role === "customer" ? "/v1/wallets/me" : "/v1/captains/me/personal-funding";
      const cursor = Buffer.from("2026-11-20T00:00:00.123456Z|funding-boundary").toString("base64url");
      const history = { actorId, currency: "YER", items: [{ fundingId: "funding-older", amountYer: "9007199254740993", postedAt: "2026-11-20T00:00:00.123455Z" }], hasMore: false, nextCursor: null };
      const balance = role === "customer"
        ? { actorId, currency: "YER", balanceYer: "9007199254740993", availableYer: "9007199254740992" }
        : { actorId, currency: "YER", postedPersonalFundingYer: "9007199254740993" };
      const cases = [
        { operation: role === "customer" ? "getCurrentCustomerWalletBalance" : "getCurrentCaptainPersonalFundingBalance", path, value: balance,
          local: () => (role === "customer" ? sdk.readCurrentCustomerWallet : sdk.readCurrentCaptainPersonalFunding)(host,native,actorId,signal()),
          web: () => role === "customer" ? browser.customerBalance(signal()) : browser.captainFunding(signal()) },
        { operation: role === "customer" ? "listCurrentCustomerWalletTransactions" : "listCurrentCaptainPersonalFundingTransactions", path: path + "/transactions?cursor=" + cursor, value: history,
          local: () => (role === "customer" ? sdk.readCurrentCustomerWalletTransactions : sdk.readCurrentCaptainPersonalFundingTransactions)(host,native,actorId,signal(),cursor),
          web: () => browser.history(signal(),cursor) },
      ];
      if (role === "customer") cases.push({
        operation: "getCurrentCustomerOrderPaymentAllocation", path: path + "/order-payment-allocations/" + checkoutId,
        value: { actorId, checkoutId, allocation: { storeId:"store-a",method:"MIXED",totalYer:"9007199254740993",walletYer:"9007199254740992",cashYer:"1",currency:"YER",state:"ALLOCATED" } },
        local: () => sdk.readCurrentCustomerOrderPaymentAllocation(host,native,actorId,checkoutId,signal()),
        web: () => browser.customerAllocation(signal(),checkoutId),
      });
      else cases.push(
        {
          operation: "getCurrentCaptainCodCoverage", path: "/v1/captains/me/cod-coverage",
          value: { actorId, currency: "YER", postedPersonalFundingYer: "9007199254740993", activeCodHoldYer: "1", debitedCodYer: "2", availableCodCoverYer: "9007199254740990" },
          local: () => sdk.readCurrentCaptainCodCoverage(host, native, actorId, signal()),
          web: () => browser.captainCodCoverage(signal()),
        },
        {
          operation: "getCurrentCaptainCodHold", path: "/v1/captains/me/cod-holds/assign-0001",
          value: { actorId, assignmentId: "assign-0001", hold: { orderId: "order-0001", storeId: "store-a", relationshipRevision: 3, orderTotalYer: "9007199254740993", cashYer: "1", currency: "YER", state: "HELD" } },
          local: () => sdk.readCurrentCaptainCodHold(host, native, actorId, "assign-0001", signal()),
          web: () => browser.captainCodHold(signal(), "assign-0001"),
        },
      );
      let active, value, calls = 0, grants = 0;
      t.mock.method(globalThis, "fetch", async (raw, init) => {
        const address = String(raw);
        if (address === identity + "/v1/browser/sessions/current") {
          const {familyId:id,...proof}=session;
          return json({enabled:true,renewalRequired:false,session:proof,familyId:id});
        }
        if (address === identity + "/v1/browser/sessions/owner-grant") {
          grants++;
          assert.equal(init.headers["X-Bthwani-Owner-Operation"],active.operation);
          return json({grant,expiresAt:new Date(Date.now()+15000).toISOString()});
        }
        const local = address.startsWith(host);
        assert.equal(address,(local?host:wallet)+active.path);
        assert.equal(init.headers.Authorization,"Bearer "+(local?native:grant));
        assert.equal(init.credentials,"omit");
        calls++;
        return json(value);
      });
      for (const item of cases) {
        active=item;
        value=item.value;
        assert.deepEqual(await item.local(),item.value);
        assert.deepEqual((await item.web()).value,item.value);
        for (const invalid of [{...item.value,actorId:"foreign-actor"}, {...item.value,extra:true}]) {
          value=invalid;
          await assert.rejects(item.local(),{status:502});
          await assert.rejects(item.web(),{status:502});
        }
      }
      assert.equal(calls,cases.length*6);
      assert.equal(grants,cases.length*3);
      const localHistory = role === "customer" ? sdk.readCurrentCustomerWalletTransactions : sdk.readCurrentCaptainPersonalFundingTransactions;
      await assert.rejects(localHistory(host,native," invalid actor",signal()),{status:400});
      await assert.rejects(localHistory(host,native,actorId,signal(),"bad"),{status:400});
      assert.throws(()=>browser.history(signal(),"bad"),{status:400});
      assert.equal(calls,cases.length*6);
      assert.equal(grants,cases.length*3);
    });
  }
});

test("WLT retains the time observed by Identity throughout the same browser grant exchange", async t => {
  const {createBrowserFinancialAccess} = await import("./browser-financial-access.ts");
  for (const phase of ["dispatch","settlement"]) await t.test(phase,async t=>{
    const prior=Object.getOwnPropertyDescriptor(globalThis,"location");
    Object.defineProperty(globalThis,"location",{configurable:true,value:{origin:"http://customer.bthwani.localhost:8081"}});
    t.after(()=>prior?Object.defineProperty(globalThis,"location",prior):Reflect.deleteProperty(globalThis,"location"));
    const start=Date.now();
    let wall=start,elapsed=0,observations=0,sent=0;
    t.mock.method(Date,"now",()=>wall);
    t.mock.method(performance,"now",()=>elapsed);
    const proof={actorId,role:"customer",sessionExpiresAt:new Date(start+60000).toISOString()};
    t.mock.method(globalThis,"fetch",async input=>{
      const url=String(input);
      if(url===identity+"/v1/browser/sessions/current"){
        if(++observations===1)wall=start+10000;
        return json({enabled:true,renewalRequired:false,session:proof,familyId});
      }
      if(url===identity+"/v1/browser/sessions/owner-grant"){
        wall=start;
        return json({grant,expiresAt:new Date(start+15000).toISOString()});
      }
      assert.fail("unexpected transport");
    });
    const owner=createBrowserFinancialAccess(identity,wallet,{...proof,familyId},["customer"]);
    await assert.rejects(owner.execute("getCurrentCustomerWalletBalance",signal(),async (_grant,_signal,dispatch)=>{
      if(phase==="dispatch")elapsed+=5001;
      dispatch();
      sent++;
      if(phase==="settlement")elapsed+=5001;
      return {actorId};
    }));
    assert.equal(sent,phase==="dispatch"?0:1);
  });
});

test("financial dispatch capability cannot escape its original exchange, even without dispatch", async t => {
  const { createBrowserFinancialAccess } = await import("./browser-financial-access.ts");
  const old = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://customer.bthwani.localhost:8081" } });
  t.after(() => old ? Object.defineProperty(globalThis, "location", old) : Reflect.deleteProperty(globalThis, "location"));
  const proof = { actorId, role: "customer", sessionExpiresAt: new Date(Date.now() + 60000).toISOString() };
  t.mock.method(globalThis, "fetch", async raw => {
    const url = String(raw);
    if (url === identity + "/v1/browser/sessions/current") return json({ enabled: true, renewalRequired: false, session: proof, familyId });
    if (url === identity + "/v1/browser/sessions/owner-grant") return json({ grant, expiresAt: new Date(Date.now() + 15000).toISOString() });
    assert.fail("unexpected transport");
  });
  const owner = createBrowserFinancialAccess(identity, wallet, { ...proof, familyId }, ["customer"]);
  for (const refused of [false, true]) {
    let retained;
    await assert.rejects(owner.execute("getCurrentCustomerWalletBalance", signal(), async (_grant, _signal, dispatch) => {
      retained = dispatch;
      if (refused) throw Error("transport refused before dispatch");
      return { actorId };
    }));
    assert.throws(() => retained(), { status: 503 });
  }
  let retained;
  const result = await owner.execute("getCurrentCustomerWalletBalance", signal(), async (_grant, _signal, dispatch) => {
    retained = dispatch;
    dispatch();
    assert.throws(() => dispatch(), { status: 503 });
    return Object.freeze({ actorId });
  });
  assert.throws(() => retained(), { status: 503 });
  assert.equal(Reflect.set(result, "expiresAt", Infinity), false);
  assert.equal(Reflect.set(result, "value", { actorId: "foreign" }), false);
  assert.equal(result.expiresAt, Date.parse(proof.sessionExpiresAt));
});

test("financial dispatch and settlement bind the final elapsed observation to every grant", async t => {
  const { createBrowserFinancialAccess } = await import("./browser-financial-access.ts");
  const { wltBrowserGrantRoles, wltOperations } = await import("./generated/wlt-operations.ts");
  assert.deepEqual(Object.keys(wltBrowserGrantRoles).sort(), Object.keys(wltOperations).filter(key => key !== "getWltDevelopmentHealth").sort());
  const ports = { customer: 8081, merchant: 8082, captain: 8083 };
  for (const [operation, [role]] of Object.entries(wltBrowserGrantRoles)) {
    for (const phase of ["dispatch", "settlement"]) {
      for (const bound of ["grant", "session", "budget", ...(phase === "settlement" ? ["observed"] : [])]) {
        for (const refusal of [false, true]) {
          for (const offset of [-1, 0, 1]) {
            await t.test([operation, phase, bound, refusal, offset].join("/"), async t => {
              const prior = Object.getOwnPropertyDescriptor(globalThis, "location");
              Object.defineProperty(globalThis, "location", { configurable: true, value: {
                origin: role === "operator" ? "http://localhost:13000" : "http://" + role + ".bthwani.localhost:" + ports[role],
              } });
              t.after(() => prior ? Object.defineProperty(globalThis, "location", prior) : Reflect.deleteProperty(globalThis, "location"));
              const start = Date.now();
              const cutoff = bound === "budget" ? 12000 : 1000;
              const grantLifetime = bound === "budget" ? 15000 : bound === "observed" ? 5000 : 1000;
              const proof = { actorId, role, sessionExpiresAt: new Date(start + (bound === "session" ? 1000 : 60000)).toISOString() };
              let elapsed = 100, armed = false, samples = 0, advanced = false, sent = 0, observations = 0;
              t.mock.method(Date, "now", () => start);
              t.mock.method(performance, "now", () => {
                if (armed && ++samples === 6) {
                  advanced = true;
                  elapsed = 100 + cutoff + offset;
                }
                return elapsed;
              });
              const nativeSet = globalThis.setTimeout;
              const nativeClear = globalThis.clearTimeout;
              let grantTimer;
              t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => {
                const handle = nativeSet(callback, delay, ...args);
                if (delay === Math.min(grantLifetime, 12000)) grantTimer = handle;
                return handle;
              });
              t.mock.method(globalThis, "clearTimeout", handle => {
                nativeClear(handle);
                if (phase === "settlement" && grantTimer !== undefined && handle === grantTimer && sent === 1) armed = true;
              });
              t.mock.method(globalThis, "fetch", async input => {
                const url = String(input);
                if (url === identity + "/v1/browser/sessions/current") {
                  observations++;
                  const current = bound === "observed" && sent ? { ...proof, sessionExpiresAt: new Date(start + 1000).toISOString() } : proof;
                  return json({ enabled: true, renewalRequired: false, session: current, familyId });
                }
                if (url === identity + "/v1/browser/sessions/owner-grant") {
                  return json({ grant, expiresAt: new Date(start + grantLifetime).toISOString() });
                }
                assert.fail("unexpected owner transport");
              });
              const owner = createBrowserFinancialAccess(identity, wallet, { ...proof, familyId }, [role]);
              const boundary = wltOperations[operation].method === "POST" ? {
                admitted: () => true,
                notSent: () => new Error("NOT_SENT"),
                unconfirmed: () => new Error("UNCONFIRMED"),
              } : undefined;
              const marker = new Error("owner refusal fixture");
              const receipt = { actorId };
              let result;
              try {
                result = await owner.execute(operation, signal(), async (_grant, _signal, dispatch) => {
                  if (phase === "dispatch") armed = true;
                  dispatch();
                  sent++;
                  if (refusal) throw marker;
                  return receipt;
                }, boundary);
              } catch (error) { result = error; }
              assert.equal(advanced, true, "the final elapsed sample must actually cross or approach the cutoff");
              assert.equal(sent, phase === "dispatch" && offset >= 0 ? 0 : 1);
              if (offset < 0) {
                if (refusal) assert.equal(result, marker);
                else assert.equal(result.value, receipt);
              } else {
                assert.ok(result instanceof Error && result !== marker, "stale owner result must not escape");
                if (boundary) assert.equal(result.message, phase === "dispatch" ? "NOT_SENT" : "UNCONFIRMED");
              }
              assert.ok(observations >= 1);
            });
          }
        }
      }
    }
  }
});

test("financial timer callbacks belong only to their original active reservation", async t => {
  const { createBrowserFinancialAccess } = await import("./browser-financial-access.ts");
  for (const phase of ["retired", "active", "registration"]) {
    await t.test(phase, async t => {
      const prior = Object.getOwnPropertyDescriptor(globalThis, "location");
      Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://merchant.bthwani.localhost:8082" } });
      t.after(() => prior ? Object.defineProperty(globalThis, "location", prior) : Reflect.deleteProperty(globalThis, "location"));
      const start = Date.now();
      const proof = { actorId, role: "merchant", sessionExpiresAt: new Date(start + 60000).toISOString() };
      t.mock.method(Date, "now", () => start);
      t.mock.method(performance, "now", () => 100);
      const nativeSet = globalThis.setTimeout;
      const nativeClear = globalThis.clearTimeout;
      let initial, issued, issuedHandle, cleared = false, sent = 0;
      t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => {
        const handle = nativeSet(callback, delay, ...args);
        if (!initial && delay === 12000) initial = callback;
        if (delay === 1000) {
          issued = callback;
          issuedHandle = handle;
          if (phase === "registration") issued();
        }
        return handle;
      });
      t.mock.method(globalThis, "clearTimeout", handle => {
        nativeClear(handle);
        if (issuedHandle !== undefined && handle === issuedHandle) {
          cleared = true;
          if (phase === "retired") issued();
        }
      });
      t.mock.method(globalThis, "fetch", async input => {
        const url = String(input);
        if (url === identity + "/v1/browser/sessions/current") return json({ enabled: true, renewalRequired: false, session: proof, familyId });
        if (url === identity + "/v1/browser/sessions/owner-grant") return json({ grant, expiresAt: new Date(start + 1000).toISOString() });
        assert.fail("unexpected owner transport");
      });
      const owner = createBrowserFinancialAccess(identity, wallet, { ...proof, familyId }, ["merchant"]);
      let result;
      try {
        result = await owner.execute("recordIsolatedMerchantAgreementDecision", signal(), async (_grant, exchangeSignal, dispatch) => {
          assert.equal(typeof initial, "function");
          assert.equal(typeof issued, "function");
          initial();
          assert.equal(exchangeSignal.aborted, false, "retired initial timer cannot cancel its successor");
          dispatch();
          sent++;
          if (phase === "active") {
            issued();
            assert.equal(exchangeSignal.aborted, true, "current timer must cancel pending work");
          }
          return { actorId };
        }, { admitted: () => true, notSent: () => new Error("NOT_SENT"), unconfirmed: () => new Error("UNCONFIRMED") });
      } catch (error) { result = error; }
      assert.equal(cleared, true, "the exact issued timer must be released");
      assert.equal(sent, phase === "registration" ? 0 : 1);
      if (phase === "retired") assert.deepEqual(result.value, { actorId });
      else assert.equal(result.message, phase === "active" ? "UNCONFIRMED" : "NOT_SENT");
    });
  }
});
