import assert from "node:assert/strict";
import { test } from "node:test";
import { readOrderPayment, readVerifiedWallet, readVerifiedWalletTransactions } from "./wallet-read.web.ts";

const checkoutId = "checkout-00000000000000000000000000000001";
const actorId = "synthetic-customer";
const session = () => ({ actorId, role: "customer", sessionExpiresAt: new Date(Date.now() + 600000).toISOString() });
const balance = { actorId, currency: "YER", balanceYer: "9007199254740993", availableYer: "9007199254740993" };
const history = { actorId, currency: "YER", items: [], hasMore: false, nextCursor: null };
const allocation = { storeId: "store-a", method: "MIXED", totalYer: "150", walletYer: "100", cashYer: "50", currency: "YER", state: "ALLOCATED" };
const payment = { actorId, checkoutId, allocation };
const cursor = Buffer.from("2026-11-20T00:00:00Z|funding-001").toString("base64url");
const signal = () => AbortSignal.timeout(3000);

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
  const one = await readVerifiedWallet(signal());
  assert.equal(one.kind, "ready");
  assert.equal(one.familyId, first);
  assert.deepEqual(one.balance, balance);
  assert.equal(observations, 3, "one renewal, one grant observation, one SDK settlement");
  const page = await readVerifiedWalletTransactions(signal(), cursor, actorId, first);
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
  assert.deepEqual(await readVerifiedWallet(signal(), actorId, first), { kind: "unavailable" });
  assert.equal(observations, 12, "WLT denial is not another Identity lookup or logout");
  refusal = false;
  disableOnRead = true;
  assert.deepEqual(await readVerifiedWallet(signal(), actorId, first), { kind: "unavailable" });
  assert.equal(observations, 15);
  disableOnRead = false;
  disabled = false;
  replaceOnRead = true;
  assert.deepEqual(await readVerifiedWallet(signal(), actorId, first), { kind: "signed-out" });
  const count = calls.length;
  assert.deepEqual(await readVerifiedWalletTransactions(signal(), cursor, actorId, first), { kind: "signed-out" });
  assert.deepEqual(await readVerifiedWallet(signal(), actorId), { kind: "signed-out" });
  assert.equal(calls.length, count);
});

test("stale Web financial reads never renew a replacement browser family", async t => {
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
    () => readVerifiedWallet(signal(), actorId, first),
    () => readVerifiedWalletTransactions(signal(), cursor, actorId, first),
    () => readOrderPayment(actorId, "store-a", checkoutId, signal(), first),
  ]) {
    renewalRequired = true;
    calls.length = 0;
    assert.deepEqual(await read(), { kind: "signed-out" });
    assert.deepEqual(calls, [[identity + "/v1/browser/sessions/current", "GET"]]);
  }
});

test("financial read settlement observes the initiating family without rotating its replacement", async t => {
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
    () => readVerifiedWallet(signal(), actorId, first),
    () => readVerifiedWalletTransactions(signal(), cursor, actorId, first),
    () => readOrderPayment(actorId, "store-a", checkoutId, signal(), first),
  ]) {
    familyId = first;
    assert.deepEqual(await read(), { kind: "signed-out" });
  }
  assert.equal(dispatches, 3);
  assert.equal(refreshes, 0);
});

test("DSH checkout identity and Store selector are verified before financial admission", async t => {
  const fetch=t.mock.method(globalThis,"fetch",()=>assert.fail("invalid reference must not reach an owner"));
  const family="12345678-1234-4234-8234-123456789abc";
  for (const [store,id] of [["store-a",checkoutId+"\n"],["store-a",checkoutId.slice(0,-1)],["store-a",checkoutId.toUpperCase()],["store-a","multi-"+checkoutId],["store-a","funding-001"],["../store",checkoutId],["",checkoutId],["store-a",null]]) {
    assert.deepEqual(await readOrderPayment(actorId,store,id,signal(),family),{kind:"unavailable"});
  }
  assert.equal(fetch.mock.callCount(),0);
});

test("malformed WLT continuation is rejected before Customer Identity admission",async t=>{
  const previous=Object.getOwnPropertyDescriptor(globalThis,"location");
  Object.defineProperty(globalThis,"location",{configurable:true,value:{origin:"http://customer.bthwani.localhost:8081"}});
  t.after(()=>previous?Object.defineProperty(globalThis,"location",previous):Reflect.deleteProperty(globalThis,"location"));
  const fetch=t.mock.method(globalThis,"fetch",()=>Response.json({enabled:true,session:null,familyId:null,renewalRequired:false},{headers:{"Cache-Control":"no-store"}}));
  const family="12345678-1234-4234-8234-123456789abc";
  for(const invalid of ["a".repeat(24),cursor+"\n",Buffer.from("2026-02-30T00:00:00Z|funding-001").toString("base64url"),Buffer.from("2026-11-20T00:00:00.100Z|funding-001").toString("base64url")]){
    assert.deepEqual(await readVerifiedWalletTransactions(signal(),invalid,actorId,family),{kind:"unavailable"});
  }
  assert.equal(fetch.mock.callCount(),0);
});

test("native finance uses one reader contract and never admits a browser family", async t => {
  const { createNativeWalletReaders } = await import("./wallet-read-operations.ts");
  const origin="http://127.0.0.1:3213";
  const token=Buffer.alloc(32,9).toString("base64url");
  const expiresAt=Date.now()+60000;
  let admissions=0;
  const readers=createNativeWalletReaders(origin,async (_signal, read, expected)=>{
    admissions++;
    assert.equal(expected,actorId);
    return {kind:"ready",value:await read(token,actorId),expiresAt};
  });
  const calls=[];
  t.mock.method(globalThis,"fetch",async (url,init)=>{
    assert.equal(init.method,"GET");
    assert.equal(new Headers(init.headers).get("Authorization"),"Bearer "+token);
    assert.ok(String(url).startsWith(origin+"/v1/wallets/me"));
    calls.push(String(url));
    return Response.json(String(url).includes("transactions")?history:String(url).includes("order-payment-allocations")?payment:balance,{headers:{"Cache-Control":"no-store"}});
  });
  for(const family of ["12345678-1234-4234-8234-123456789abc","",null]){
    assert.deepEqual(await readers.readVerifiedWallet(signal(),actorId,family),{kind:"signed-out"});
    assert.deepEqual(await readers.readVerifiedWalletTransactions(signal(),cursor,actorId,family),{kind:"signed-out"});
    assert.deepEqual(await readers.readOrderPayment(actorId,"store-a",checkoutId,signal(),family),{kind:"signed-out"});
  }
  assert.equal(admissions,0);
  assert.equal(calls.length,0);
  assert.deepEqual(await readers.readVerifiedWallet(signal(),actorId),{kind:"ready",balance,expiresAt});
  assert.deepEqual(await readers.readVerifiedWalletTransactions(signal(),cursor,actorId),{kind:"ready",history,expiresAt});
  assert.deepEqual(await readers.readOrderPayment(actorId,"store-a",checkoutId,signal()),{kind:"ready",value:payment,expiresAt});
  assert.equal(admissions,3);
  assert.equal(calls.length,3);
});


test("financial read cannot publish expired evidence after wall-clock rollback", async t => {
  const { runWalletRead }=await import("./wallet-read-operations.ts");
  const start=Date.now();
  let wall=start, monotonic=100;
  t.mock.method(Date,"now",()=>wall);
  t.mock.method(performance,"now",()=>monotonic);
  const result=await runWalletRead(signal(),async()=>{
    wall=start-10000; monotonic+=1000;
    return {kind:"ready",value:balance,expiresAt:start+500};
  });
  assert.deepEqual(result,{kind:"unavailable"});
});
