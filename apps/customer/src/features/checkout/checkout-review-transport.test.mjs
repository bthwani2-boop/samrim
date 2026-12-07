import assert from "node:assert/strict";
import { test } from "node:test";
import { readCheckoutReview } from "./checkout-review-transport.web.ts";

const actorId = "customer-a";
const storeId = "store-a";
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
  const shortened = expiresAt - 60000;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.ok(!url.startsWith("/api/"), "direct review used application relay");
    if (url === identity + "/v1/browser/sessions/current") {
      observations++;
      return json({ enabled: true, session: observations === 6 ? { ...verified, sessionExpiresAt: new Date(shortened).toISOString() } : verified, familyId: current, renewalRequired: current === replacement });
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
  assert.deepEqual(await read(), { kind: "conflict", code: "CART_VERSION_CONFLICT", expiresAt: shortened });
  assert.equal(observations, 6, "a settled refusal must not re-observe or widen the SDK expiry");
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

test("native review rejects a browser family before entering the credential or commerce owner",async t=>{
  const {createNativeCheckoutReview}=await import("./checkout-review-read.ts");
  let calls=0;
  const fetch=t.mock.method(globalThis,"fetch",()=>assert.fail("invalid native context reached network"));
  const read=createNativeCheckoutReview("http://127.0.0.1:3212",async()=>{calls++;assert.fail("invalid context entered native credentials");});
  for(const family of ["12345678-1234-4234-8234-123456789abc","",null]){
    assert.deepEqual(await read(actorId,storeId,input,signal(),family),{kind:"signed-out"});
  }
  assert.equal(calls,0);
  assert.equal(fetch.mock.callCount(),0);
});

test("native review obtains the DSH result through the initiating native Identity readback",async t=>{
  const {createNativeCheckoutReview}=await import("./checkout-review-read.ts");
  const origin="http://127.0.0.1:3212", token=Buffer.alloc(32,8).toString("base64url");
  const expiresAt=Date.now()+60000;
  let admissions=0, settlements=0, status=200, response=review, settled=true;
  const read=createNativeCheckoutReview(origin,async (lifetime,exchange,expected)=>{
    assert.equal(expected,actorId);
    admissions++;
    let outcome;
    try { outcome={kind:"ready",value:await exchange(token,actorId),expiresAt}; }
    catch(error) { outcome={kind:"settled-error",error,expiresAt}; }
    lifetime.throwIfAborted();
    settlements++;
    return settled ? outcome : {kind:"signed-out"};
  });
  const fetch=t.mock.method(globalThis,"fetch",async (url,init)=>{
    assert.equal(String(url),origin+"/v1/carts/"+storeId+"/checkout-review");
    assert.equal(init.method,"POST");
    assert.equal(new Headers(init.headers).get("Authorization"),"Bearer "+token);
    assert.deepEqual(JSON.parse(init.body),input);
    return json(response,status);
  });
  assert.deepEqual(await read(actorId,storeId,input,signal()),{kind:"ready",review,expiresAt});
  status=409; response={error:"CART_VERSION_CONFLICT"};
  assert.deepEqual(await read(actorId,storeId,input,signal()),{kind:"conflict",code:"CART_VERSION_CONFLICT",expiresAt});
  settled=false;
  assert.deepEqual(await read(actorId,storeId,input,signal()),{kind:"signed-out"});
  assert.equal(admissions,3);
  assert.equal(settlements,3);
  assert.equal(fetch.mock.callCount(),3);
});

test("checkout review consumes only the owner-captured selection, not a second property read", async () => {
  const { runCheckoutReview } = await import("./checkout-review-read.ts");
  let reads = 0;
  const command = new Proxy({...input}, {get(target, key, receiver) {
    reads++;
    return key === "expectedCartVersion" ? 5 : Reflect.get(target,key,receiver);
  }});
  const expiresAt = Date.now()+60000;
  const result = await runCheckoutReview(actorId,storeId,command,signal(),async submitted => {
    assert.deepEqual(submitted,input);
    assert.ok(Object.isFrozen(submitted));
    return {kind:"ready",review,expiresAt};
  });
  assert.deepEqual(result,{kind:"ready",review,expiresAt});
  assert.equal(reads,0);
});
test("checkout review cannot regain expired evidence after a backward wall-clock correction", async t => {
  const { runCheckoutReview } = await import("./checkout-review-read.ts");
  const start=Date.now();
  let wall=start, mono=100;
  t.mock.method(Date,"now",()=>wall);
  t.mock.method(performance,"now",()=>mono);
  const result=await runCheckoutReview(actorId,storeId,input,signal(),async()=>{
    wall=start-10000; mono+=1000;
    return {kind:"ready",review,expiresAt:start+500};
  });
  assert.deepEqual(result,{kind:"unavailable"});
});

test("checkout lifetime rejects invalid clocks and cancelled admission before any exchange", async t => {
  const { runCheckoutReview } = await import("./checkout-review-read.ts");
  const operation = async () => assert.fail("invalid clock or cancellation admitted");
  assert.deepEqual(await runCheckoutReview(actorId,storeId,input,AbortSignal.abort(),operation),{kind:"unavailable"});
  t.mock.method(performance,"now",()=>NaN);
  assert.deepEqual(await runCheckoutReview(actorId,storeId,input,signal(),operation),{kind:"unavailable"});
});
