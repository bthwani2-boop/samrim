import assert from "node:assert/strict";
import { test } from "node:test";
import { createBrowserCustomerCommerce } from "./browser-customer-commerce.ts";
import * as cartOwner from "./customer-cart.ts";
import * as checkout from "./customer-checkout-review.ts";
import { browserOwnerRequest } from "./private-owner-request.ts";

const identity = "http://identity.bthwani.localhost:3211";
const dsh = "http://dsh.bthwani.localhost:3212";
const actor = "customer-a";
const familyId = "12345678-1234-4234-8234-123456789abc";
const replacement = "12345678-1234-4234-8234-123456789abd";
const grant = Buffer.alloc(68, 7).toString("base64url");
const signal = () => new AbortController().signal;
const id = "addr-00000000000000000000000000000001";
const store = "store-a";
const change = { cityId: "sanaa", label: "Home", details: "Street one", latitude: 15.3, longitude: 44.2, expectedVersion: 0 };
const { expectedVersion: _version, ...fields } = change;
const address = { id, ...fields, version: 1 };
const page = { actorId: actor, items: [address] };
const receipt = { actorId: actor, address, replay: false };
const read = { actorId: actor, address };
const eligibility = { actorId: actor, storeId: store, addressId: id, status: "UNAVAILABLE" };
const input = { expectedCartVersion: 4, salesChannel: "DIRECT", recipientPurpose: "SELF", fulfillmentMode: "CUSTOMER_PICKUP" };
const review = { actorId: actor, storeId: store, cartVersion: 4,
  salesChannel: "DIRECT", recipientPurpose: "SELF", fulfillmentMode: "CUSTOMER_PICKUP",
  merchandise: { actorId: actor, storeId: store, cartVersion: 4,
    lines: [{ offerId: "offer-a", variantId: "variant-a", quantity: 2, unitYer: "550", lineTotalYer: "1100" }],
    merchandiseSubtotalYer: "1100", checkoutReady: false },
  storeSchedule: { status: "OPEN_BY_SCHEDULE", version: 3 },
  cityFulfillmentPolicy: { storeRelation: "DIRECT", status: "UNCONFIGURED" },
  checkoutReady: false, blockers: ["FULFILLMENT_MODE_NOT_ADMITTED", "PAYABLE_QUOTE_NOT_AVAILABLE", "PAYMENT_ALLOCATION_NOT_AVAILABLE"] };
const child = { checkoutId: "checkout-0123456789abcdef0123456789abcdef", operationId: "checkout-intent-test",
  actorId: actor, storeId: store, cartVersion: 4, salesChannel: "DIRECT", recipientPurpose: "SELF",
  fulfillmentMode: "CUSTOMER_PICKUP", status: "INTENT_RECORDED" };
const children = [child, {...child, storeId: "store-b", operationId: "another-child", checkoutId: "checkout-1123456789abcdef0123456789abcdef"}];
const selection = children.map(({storeId, operationId}) => ({storeId, operationId}));
const parent = "parent-operation";
const composition = {parentCheckoutId: "multi-checkout-0123456789abcdef0123456789abcdef", actorId: actor, operationId: parent, children, status: "COMPOSITION_RECORDED"};
const cart = {actorId:actor, storeId:store, version:4, lines:[{offerId:'offer-a',variantId:'variant-a',name:'Test',quantity:2,previewUnitYer:'550',previewAvailable:true}]};
const cartChange = {operationId:'cart-change-0001',expectedVersion:4,lines:[{offerId:'offer-a',quantity:2}]};
const cartReceipt = {cart:{...cart,version:5},replay:false};
const favorites = {actorId: actor, storeIds: [store]};
const favorite = {actorId: actor, storeId: store, favorite: true};
const json = (v, status = 200) => Response.json(v, {status, headers: {"Cache-Control":"no-store"}});
function setup(t) {
  const old = Object.getOwnPropertyDescriptor(globalThis,"location");
  Object.defineProperty(globalThis,"location",{configurable:true,value:{origin:"http://customer.bthwani.localhost:8081"}});
  t.after(()=>old?Object.defineProperty(globalThis,"location",old):Reflect.deleteProperty(globalThis,"location"));
  return {actorId:actor,role:"customer",familyId,sessionExpiresAt:new Date(Date.now()+60000).toISOString()};
}

test("all seventeen browser commerce operations use exact grants, body and owner projection", async t=>{
  const session=setup(t);
  const sdk=createBrowserCustomerCommerce(identity,dsh,session);
  let sent=0, dispatched=0, observations=0, current=familyId, mode="valid";
  const rows=[
    ["listCurrentCustomerCarts","GET","/v1/carts",undefined,{actorId:actor,carts:[{storeId:store,storeName:"Test",version:4,lineCount:1}]},()=>sdk.listCarts(signal())],
    ["getCurrentCustomerCart","GET","/v1/carts/"+store,undefined,cart,()=>sdk.readCart(signal(),store)],
    ["estimateCurrentCustomerCartMerchandise","GET","/v1/carts/"+store+"/merchandise-estimate?expectedVersion=4",undefined,review.merchandise,()=>sdk.estimateCart(signal(),store,4)],
    ["replaceCurrentCustomerCart","PUT","/v1/carts/"+store,cartChange,cartReceipt,()=>sdk.replaceCart(signal(),store,cartChange,()=>dispatched++)],
    ["listCurrentCustomerAddresses","GET","/v1/addresses",undefined,page,()=>sdk.listAddresses(signal())],
    ["getCurrentCustomerAddress","GET","/v1/addresses/"+id,undefined,read,()=>sdk.getAddress(signal(),id)],
    ["saveCurrentCustomerAddress","PUT","/v1/addresses/"+id,change,receipt,()=>sdk.saveAddress(signal(),id,change,()=>dispatched++)],
    ["evaluateCurrentCustomerDeliveryAddress","GET","/v1/carts/"+store+"/serviceability?addressId="+id,undefined,eligibility,()=>sdk.serviceability(signal(),store,id)],
    ["reviewCurrentCustomerCheckout","POST","/v1/carts/"+store+"/checkout-review",input,review,()=>sdk.review(signal(),store,input)],
    ["listCurrentCustomerCheckoutIntents","GET","/v1/carts/"+store+"/checkout-intents",undefined,{actorId:actor,storeId:store,intents:[child]},()=>sdk.listIntents(signal(),store)],
    ["readCurrentCustomerCheckoutIntent","GET","/v1/carts/"+store+"/checkout-intents/"+child.operationId,undefined,child,()=>sdk.readIntent(signal(),store,child.operationId)],
    ["recordCurrentCustomerCheckoutIntent","POST","/v1/carts/"+store+"/checkout-intents/"+child.operationId,input,child,()=>sdk.recordIntent(signal(),store,child.operationId,input,()=>dispatched++)],
    ["readCurrentCustomerCheckoutComposition","GET","/v1/customers/me/multi-store-checkouts/"+parent,undefined,composition,()=>sdk.readComposition(signal(),parent)],
    ["recordCurrentCustomerCheckoutComposition","POST","/v1/customers/me/multi-store-checkouts/"+parent,{children:selection},composition,()=>sdk.recordComposition(signal(),parent,selection.slice().reverse(),()=>dispatched++)],
    ["listCurrentCustomerFavoriteStores","GET","/v1/customers/me/favorite-stores",undefined,favorites,()=>sdk.listFavorites(signal())],
    ["getCurrentCustomerFavoriteStore","GET","/v1/customers/me/favorite-stores/"+store,undefined,favorite,()=>sdk.getFavorite(signal(),store)],
    ["setCurrentCustomerFavoriteStore","PUT","/v1/customers/me/favorite-stores/"+store,{favorite:true},favorite,()=>sdk.setFavorite(signal(),store,true,()=>dispatched++)],
  ];
  let row=rows[0];
  t.mock.method(globalThis,"fetch",async(url,init)=>{
    if(url===identity+"/v1/browser/sessions/current"){
      observations++;
      assert.equal(init.credentials,"include");
      return json({enabled:true,renewalRequired:false,session:{actorId:actor,role:"customer",sessionExpiresAt:session.sessionExpiresAt},familyId:current});
    }
    if(url===identity+"/v1/browser/sessions/owner-grant"){
      assert.equal(init.headers["X-Bthwani-Owner-Operation"],row[0]);
      assert.equal(init.headers["X-Session-Context"],"customer:"+actor+":"+familyId);
      return json({grant,expiresAt:new Date(Date.now()+15000).toISOString()});
    }
    assert.equal(url,dsh+row[2]);
    assert.equal(init.method,row[1]);
    assert.equal(init.credentials,"omit");
    assert.equal(init.headers.Authorization,"Bearer "+grant);
    assert.equal(init.redirect,"error");
    assert.deepEqual(init.body===undefined?undefined:JSON.parse(init.body),row[3]);
    sent++;
    if(mode==="lost") throw new Error("connection lost");
    if(mode==="replaced") current=replacement;
    if(mode==="foreign") return json({...row[4],actorId:"customer-b"});
    return json(row[4]);
  });
  for(row of rows) {
    const result=await row[5]();
    assert.deepEqual(result.value,row[4]);
    assert.ok(result.expiresAt>Date.now()&&result.expiresAt<=Date.parse(session.sessionExpiresAt));
  }
  assert.equal(sent,17);
  assert.equal(dispatched,5);
  assert.equal(observations,34);
  row=rows[0]; mode="foreign";
  await assert.rejects(row[5](),{code:"OWNER_RESPONSE_INVALID"});
  row=rows.find(item=>item[0]==="recordCurrentCustomerCheckoutIntent");mode="lost";
  await assert.rejects(row[5](),{code:"OPERATION_RESULT_UNKNOWN"});
  mode="replaced";
  await assert.rejects(row[5](),{code:"OPERATION_RESULT_UNKNOWN"});
  const count=sent;
  await assert.rejects(row[5](),{code:"SESSION_CONTEXT_CHANGED"});
  assert.equal(sent,count);
  assert.throws(()=>sdk.getAddress(signal(),"foreign"),{status:400});
  assert.throws(()=>sdk.recordComposition(signal(),parent,[]),{status:400});
  assert.throws(()=>sdk.readIntent(signal(),store,child.operationId+"\n"),{status:400});
  assert.throws(()=>sdk.listIntents(signal(),store,"invalid-cursor\n"),{status:400});
  assert.throws(()=>sdk.readComposition(signal(),parent+"\n"),{status:400});
  assert.throws(()=>createBrowserCustomerCommerce(identity,dsh,{...session,role:"merchant"}),{status:401});
});
test("foreign role, credential and route cannot dispatch commerce",async t=>{
  setup(t);
  t.mock.method(globalThis,"fetch",async()=>assert.fail("unadmitted transport"));
  assert.throws(()=>browserOwnerRequest(dsh,"/v1/addresses",Buffer.alloc(32,1).toString("base64url"),"GET",undefined,signal(),4096),{code:"DSH_ENDPOINT_UNSAFE"});
  assert.throws(()=>browserOwnerRequest(dsh,"/v1/addresses?actorId=other",grant,"GET",undefined,signal(),4096),{code:"DSH_ENDPOINT_UNSAFE"});
  assert.throws(()=>browserOwnerRequest(dsh,"/v1/addresses",grant,"POST",{},signal(),4096),{code:"DSH_ENDPOINT_UNSAFE"});
  for (const [path, method, body] of [
    ["/v1/carts?actorId=other", "GET", undefined],
    ["/v1/carts/store-a?actorId=other", "GET", undefined],
    ["/v1/carts/store-a", "GET", {}],
    ["/v1/carts/store-a", "PUT", undefined],
    ["/v1/carts/store-a/merchandise-estimate?expectedVersion=01", "GET", undefined],
    ["/v1/carts/store-a/merchandise-estimate?expectedVersion=4&after=other", "GET", undefined],
    ["/v1/carts/store-a/checkout-intents?after=../other", "GET", undefined],
    ["/v1/carts/store-a/checkout-intents/checkout-intent-test?actorId=other", "POST", input],
  ]) assert.throws(()=>browserOwnerRequest(dsh,path,grant,method,body,signal(),4096),{code:"DSH_ENDPOINT_UNSAFE"});
  globalThis.location.origin="http://captain.bthwani.localhost:8083";
  assert.throws(()=>browserOwnerRequest(dsh,"/v1/addresses",grant,"GET",undefined,signal(),4096),{code:"DSH_ENDPOINT_UNSAFE"});
});

test("browser commerce rejects contradictory getter identity before any owner call", async t => {
  const session = setup(t);
  let reads = 0;
  const receipt = { ...session, get actorId() { return ++reads === 1 ? actor : "customer-b"; } };
  const fetch = t.mock.method(globalThis, "fetch", async () => assert.fail("invalid receipt dispatched"));
  assert.throws(() => createBrowserCustomerCommerce(identity, dsh, receipt), { status: 401, code: "UNAUTHENTICATED" });
  assert.equal(reads, 0);
  assert.equal(fetch.mock.callCount(), 0);
});

test("DSH browser refusal carries only the immutable settlement expiry and unknown results carry none", async t => {
  const session = setup(t);
  const sdk = createBrowserCustomerCommerce(identity, dsh, session);
  const shortened = Date.parse(session.sessionExpiresAt) - 30000;
  let observations = 0, mode = "conflict", current = familyId;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === identity + "/v1/browser/sessions/current") {
      observations++;
      return json({ enabled: true, renewalRequired: false, familyId: current,
        session: { actorId: actor, role: "customer", sessionExpiresAt: observations % 2 === 0 ? new Date(shortened).toISOString() : session.sessionExpiresAt } });
    }
    if (url === identity + "/v1/browser/sessions/owner-grant") {
      assert.equal(init.credentials, "include");
      return json({ grant, expiresAt: new Date(Date.now() + 15000).toISOString() });
    }
    assert.equal(init.credentials, "omit");
    if (mode === "unknown") return json({ error: "OPERATION_RESULT_UNKNOWN" }, 503);
    if (mode === "replacement") current = replacement;
    return json({ error: "CART_VERSION_CONFLICT" }, 409);
  });
  const write = () => sdk.recordIntent(signal(), store, child.operationId, input);
  await assert.rejects(write(), error => {
    assert.equal(error.code, "CART_VERSION_CONFLICT");
    assert.equal(error.settledExpiresAt, shortened);
    assert.deepEqual(Object.getOwnPropertyDescriptor(error, "settledExpiresAt"), {
      value: shortened, writable: false, configurable: false, enumerable: false,
    });
    assert.throws(() => { error.settledExpiresAt = Date.parse(session.sessionExpiresAt); }, TypeError);
    return true;
  });
  assert.equal(observations, 2);
  for (const value of ["unknown", "replacement"]) {
    mode = value;
    await assert.rejects(write(), error => {
      assert.equal(error.code, "OPERATION_RESULT_UNKNOWN");
      assert.equal(error.settledExpiresAt, undefined);
      assert.equal(Object.hasOwn(error, "settledExpiresAt"), false);
      return true;
    });
  }
  assert.equal(observations, 6);
});

test("browser cart projections share the exact 64 KiB response ceiling", async t => {
  const session = setup(t);
  const sdk = createBrowserCustomerCommerce(identity,dsh,session);
  let payload, size = 65536, calls = 0, dispatches = 0;
  t.mock.method(globalThis, "fetch", async url => {
    if (url === identity + "/v1/browser/sessions/current") {
      return json({enabled:true,renewalRequired:false,session:{actorId:actor,role:"customer",sessionExpiresAt:session.sessionExpiresAt},familyId});
    }
    if (url === identity + "/v1/browser/sessions/owner-grant") {
      return json({grant,expiresAt:new Date(Date.now()+15000).toISOString()});
    }
    calls++;
    const body = JSON.stringify(payload);
    return new Response(body + " ".repeat(size - Buffer.byteLength(body)), {
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  });
  for (const [body, request, code] of [
    [cart, () => sdk.readCart(signal(),store), "OWNER_RESPONSE_INVALID"],
    [review.merchandise, () => sdk.estimateCart(signal(),store,4), "OWNER_RESPONSE_INVALID"],
    [cartReceipt, () => sdk.replaceCart(signal(),store,cartChange,()=>dispatches++), "OPERATION_RESULT_UNKNOWN"],
  ]) {
    payload = body;
    size = 65536;
    assert.deepEqual((await request()).value, body);
    size++;
    await assert.rejects(request(), {code});
  }
  assert.equal(calls, 6);
  assert.equal(dispatches, 2);
});

test("checkout owner response budgets are identical on native and browser for every operation", async t => {
  const session = setup(t);
  const sdk = createBrowserCustomerCommerce(identity, dsh, session);
  const nativeOrigin = "http://127.0.0.1:3202";
  const bearer = Buffer.alloc(32, 14).toString("base64url");
  const intentPage = { actorId: actor, storeId: store, intents: [child] };
  let body, size, declared;
  t.mock.method(globalThis, "fetch", async url => {
    if (url === identity + "/v1/browser/sessions/current") {
      return json({ enabled: true, renewalRequired: false, session: { actorId: actor, role: "customer", sessionExpiresAt: session.sessionExpiresAt }, familyId });
    }
    if (url === identity + "/v1/browser/sessions/owner-grant") {
      return json({ grant, expiresAt: new Date(Date.now() + 15000).toISOString() });
    }
    const raw = JSON.stringify(body);
    return new Response(raw + " ".repeat(size - Buffer.byteLength(raw)), {
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store",
        ...(declared ? { "Content-Length": String(size) } : {}) },
    });
  });
  const rows = [
    ["review", review, 16384, "OWNER_RESPONSE_INVALID",
      () => checkout.reviewCurrentCustomerCheckout(nativeOrigin, bearer, actor, store, input),
      () => sdk.review(signal(), store, input)],
    ["intent read", child, 4096, "OWNER_RESPONSE_INVALID",
      () => checkout.readCurrentCustomerCheckoutIntent(nativeOrigin, bearer, actor, store, child.operationId),
      () => sdk.readIntent(signal(), store, child.operationId)],
    ["intent write", child, 4096, "OPERATION_RESULT_UNKNOWN",
      () => checkout.recordCurrentCustomerCheckoutIntent(nativeOrigin, bearer, actor, store, child.operationId, input),
      () => sdk.recordIntent(signal(), store, child.operationId, input)],
    ["intent directory", intentPage, 65536, "OWNER_RESPONSE_INVALID",
      () => checkout.listCurrentCustomerCheckoutIntents(nativeOrigin, bearer, actor, store),
      () => sdk.listIntents(signal(), store)],
    ["composition read", composition, 65536, "OWNER_RESPONSE_INVALID",
      () => checkout.readCurrentCustomerCheckoutComposition(nativeOrigin, bearer, actor, parent),
      () => sdk.readComposition(signal(), parent)],
    ["composition write", composition, 65536, "OPERATION_RESULT_UNKNOWN",
      () => checkout.recordCurrentCustomerCheckoutComposition(nativeOrigin, bearer, actor, parent, selection),
      () => sdk.recordComposition(signal(), parent, selection)],
  ];
  for (const [name, payload, limit, code, native, browser] of rows) {
    for (const [surface, request] of [["native", native], ["browser", async () => (await browser()).value]]) {
      for (const mode of [false, true]) {
        await t.test(name + " " + surface + " " + (mode ? "declared" : "streamed"), async () => {
          body = payload;
          declared = mode;
          size = limit;
          assert.deepEqual(await request(), body);
          size = limit + 1;
          await assert.rejects(request(), { code });
        });
      }
    }
  }
});

test("checkout review admits a full owner projection with escaped actor and maximum cart lines", async t => {
  const longActor = "<".repeat(128);
  const longStore = "s".repeat(64);
  const version = Number.MAX_SAFE_INTEGER;
  const session = { ...setup(t), actorId: longActor };
  const sdk = createBrowserCustomerCommerce(identity, dsh, session);
  const command = { expectedCartVersion: version, salesChannel: "MARKETPLACE", recipientPurpose: "OTHER",
    recipientName: "Recipient", recipientPhone: "+967770000001", fulfillmentMode: "BTHWANI_CAPTAIN",
    addressId: id, expectedAddressVersion: version };
  const lines = Array.from({ length: 20 }, (_, i) => ({
    offerId: "o".repeat(62) + String(i).padStart(2, "0"), variantId: "v".repeat(64),
    quantity: 1, unitYer: "400000000000000000", lineTotalYer: "400000000000000000",
  }));
  const value = { ...review, actorId: longActor, storeId: longStore, cartVersion: version,
    salesChannel: command.salesChannel, recipientPurpose: command.recipientPurpose, fulfillmentMode: command.fulfillmentMode,
    merchandise: { ...review.merchandise, actorId: longActor, storeId: longStore, cartVersion: version,
      lines, merchandiseSubtotalYer: "8000000000000000000" },
    delivery: { actorId: longActor, storeId: longStore, addressId: id, status: "SERVICEABLE",
      evidence: { storeCityId: longStore, addressCityId: longStore, addressVersion: version, policyVersion: version,
        radiusMetres: 2147483647, distanceMetres: 100000 } },
    distanceFeeEstimate: { policyVersion: version, distanceMetres: 100000, feeYer: "10000000" },
    storeSchedule: { status: "PAUSED", version, pausedUntil: "2099-12-31T23:59:59.999999Z" },
    cityFulfillmentPolicy: { storeRelation: "MARKETPLACE", status: "ALLOWED_BY_CITY_POLICY", version },
  };
  // The DSH jsonwire plain-error profile uses Go's V1 HTML escaping and a newline.
  const wire = JSON.stringify(value).replace(/</g, "\\u003c") + "\n";
  assert.equal(Buffer.byteLength(wire), 8424);
  assert.deepEqual(checkout.parseCustomerCheckoutReview(JSON.parse(wire), longStore, longActor, command), value);
  t.mock.method(globalThis, "fetch", async url => {
    if (url === identity + "/v1/browser/sessions/current") {
      return json({ enabled: true, renewalRequired: false, session: { actorId: longActor, role: "customer", sessionExpiresAt: session.sessionExpiresAt }, familyId });
    }
    if (url === identity + "/v1/browser/sessions/owner-grant") {
      return json({ grant, expiresAt: new Date(Date.now() + 15000).toISOString() });
    }
    return new Response(wire, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
  });
  assert.deepEqual(await checkout.reviewCurrentCustomerCheckout("http://127.0.0.1:3202",
    Buffer.alloc(32, 14).toString("base64url"), longActor, longStore, command), value);
  assert.deepEqual((await sdk.review(signal(), longStore, command)).value, value);
});

// Owner evidence must remain exact after admission, including every nested
// row, list and command identity. A caller may edit a draft, not its receipt.
test("cart and checkout owner evidence is deeply immutable on native and browser paths", async t => {
  const session = setup(t);
  const sdk = createBrowserCustomerCommerce(identity, dsh, session);
  const native = "http://127.0.0.1:3202";
  const bearer = Buffer.alloc(32, 8).toString("base64url");
  let response;
  t.mock.method(globalThis, "fetch", async url => {
    if (url === identity + "/v1/browser/sessions/current") {
      return json({ enabled: true, renewalRequired: false, session: { actorId: actor, role: "customer", sessionExpiresAt: session.sessionExpiresAt }, familyId });
    }
    if (url === identity + "/v1/browser/sessions/owner-grant") return json({ grant, expiresAt: new Date(Date.now() + 15000).toISOString() });
    return json(response);
  });
  function assertImmutable(value, expected, label) {
    assert.deepEqual(value, expected, label);
    function inspect(node, path) {
      if (node === null || typeof node !== "object") return;
      assert.equal(Object.isFrozen(node), true, path);
      for (const key of Object.keys(node)) {
        assert.equal(Reflect.set(node, key, null), false, path + "." + key);
        assert.equal(Reflect.deleteProperty(node, key), false, path + "." + key);
        inspect(node[key], path + "." + key);
      }
      assert.equal(Reflect.set(node, "unexpected", true), false, path);
    }
    inspect(value, label);
    assert.deepEqual(value, expected, label);
  }
  async function exercise(label, raw, parse, nativeRead, browserRead) {
    const original = structuredClone(raw);
    response = raw;
    assertImmutable(parse(raw), original, label + " parser");
    assertImmutable(await nativeRead(), original, label + " native");
    assertImmutable((await browserRead()).value, original, label + " browser");
    assert.deepEqual(raw, original, label + " source");
  }
  for (const value of [cart, {...cart, version: 0, lines: []}]) await t.test("cart version " + value.version, () => exercise("cart", value,
    raw => cartOwner.parseCustomerCart(raw, store, actor),
    () => cartOwner.readCurrentCustomerCart(native, bearer, store, actor, signal()),
    () => sdk.readCart(signal(), store)));
  await t.test("estimate", () => exercise("estimate", review.merchandise,
    raw => cartOwner.parseCustomerCartMerchandiseEstimate(raw, store, actor, 4),
    () => cartOwner.readCurrentCustomerCartMerchandiseEstimate(native, bearer, store, actor, 4, signal()),
    () => sdk.estimateCart(signal(), store, 4)));
  for (const replay of [false, true]) await t.test("cart mutation replay " + replay, () => exercise("cart receipt", {...cartReceipt, replay},
    raw => cartOwner.parseCustomerCartResult(raw, store, actor, cartChange),
    () => cartOwner.replaceCurrentCustomerCart(native, bearer, store, actor, cartChange, signal()),
    () => sdk.replaceCart(signal(), store, cartChange, () => {})));
  for (const storeSchedule of [{status:"UNAVAILABLE"}, review.storeSchedule, {status:"CLOSED_BY_SCHEDULE",version:3}, {status:"PAUSED",version:3}, {status:"PAUSED",version:3,pausedUntil:"2026-12-08T00:00:00Z"}]) {
    await t.test("review " + JSON.stringify(storeSchedule), () => exercise("review", {...review, storeSchedule},
      raw => checkout.parseCustomerCheckoutReview(raw, store, actor, input),
      () => checkout.reviewCurrentCustomerCheckout(native, bearer, actor, store, input, signal()),
      () => sdk.review(signal(), store, input)));
  }
  for (const status of ["SERVICEABLE", "UNSERVICEABLE"]) {
    const deliveryInput = {...input, fulfillmentMode:"BTHWANI_CAPTAIN", addressId:id, expectedAddressVersion:2};
    const serviceable = status === "SERVICEABLE";
    const value = {...review, fulfillmentMode:deliveryInput.fulfillmentMode,
      cityFulfillmentPolicy:{storeRelation:"DIRECT",status:serviceable?"ALLOWED_BY_CITY_POLICY":"DENIED_BY_CITY_POLICY",version:2},
      delivery:{actorId:actor,storeId:store,addressId:id,status,evidence:{storeCityId:"sanaa",addressCityId:serviceable?"sanaa":"aden",addressVersion:2,policyVersion:7,radiusMetres:30000,distanceMetres:serviceable?0:40000}},
      ...(serviceable?{distanceFeeEstimate:{policyVersion:7,distanceMetres:0,feeYer:"0"}}:{blockers:[...review.blockers,"ADDRESS_UNSERVICEABLE"]})};
    await t.test("delivery " + status, () => exercise("delivery review", value,
      raw => checkout.parseCustomerCheckoutReview(raw, store, actor, deliveryInput),
      () => checkout.reviewCurrentCustomerCheckout(native, bearer, actor, store, deliveryInput, signal()),
      () => sdk.review(signal(), store, deliveryInput)));
  }
  await t.test("read intent", () => exercise("intent", child,
    raw => checkout.parseCustomerCheckoutIntentReceipt(raw, actor, store, child.operationId),
    () => checkout.readCurrentCustomerCheckoutIntent(native, bearer, actor, store, child.operationId, signal()),
    () => sdk.readIntent(signal(), store, child.operationId)));
  await t.test("record intent", () => exercise("intent receipt", child,
    raw => checkout.parseCustomerCheckoutIntentReceipt(raw, actor, store, child.operationId, input),
    () => checkout.recordCurrentCustomerCheckoutIntent(native, bearer, actor, store, child.operationId, input, signal()),
    () => sdk.recordIntent(signal(), store, child.operationId, input, () => {})));
  const entries = Array.from({length:20}, (_,i) => ({...child, checkoutId:"checkout-"+i.toString(16).padStart(32,"0"),operationId:"operation-"+String(i).padStart(2,"0")}));
  for (const [after, intents, nextCursor] of [[undefined,[],undefined],[undefined,[child],undefined],[undefined,entries,entries.at(-1).operationId],[entries.at(-1).operationId,[],undefined]]) {
    const value = {actorId:actor,storeId:store,intents,...(nextCursor?{nextCursor}:{})};
    await t.test("intent page " + intents.length + " " + (after??"first"), () => exercise("intent page", value,
      raw => checkout.parseCustomerCheckoutIntentPage(raw, actor, store, after),
      () => checkout.listCurrentCustomerCheckoutIntents(native, bearer, actor, store, after, signal()),
      () => sdk.listIntents(signal(), store, after)));
  }
  await t.test("composition selection", () => {
    const draft = structuredClone(selection).reverse();
    const admitted = checkout.captureCheckoutCompositionChildren(draft);
    draft[0].storeId = "other-store";
    assertImmutable(admitted, selection, "selection");
  });
  await t.test("read composition", () => exercise("composition", composition,
    raw => checkout.parseCustomerCheckoutComposition(raw, actor, parent),
    () => checkout.readCurrentCustomerCheckoutComposition(native, bearer, actor, parent, signal()),
    () => sdk.readComposition(signal(), parent)));
  await t.test("record composition", () => exercise("composition receipt", composition,
    raw => checkout.parseCustomerCheckoutComposition(raw, actor, parent, selection),
    () => checkout.recordCurrentCustomerCheckoutComposition(native, bearer, actor, parent, selection, signal()),
    () => sdk.recordComposition(signal(), parent, selection, () => {})));
});
