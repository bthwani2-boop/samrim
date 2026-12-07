import assert from "node:assert/strict";
import { test } from "node:test";
import { createBrowserCustomerOrders, createBrowserOperatorOrderPreparation, createBrowserOperatorOrderStageTarget, readOrderStageTarget, listCurrentCustomerOrders, listCurrentMerchantStoreOrders, orderDirectoryEntryPrecedes, readOrderPreparation, settleDshOwnerRefusal } from "./index.ts";

const origin = "http://127.0.0.1:3212";
const bearer = Buffer.alloc(32).toString("base64url");
const store = "store-a";
const order = "order-00000000000000000000000000000001";
const pickup = { storeId: store, orderId: order, fulfillmentMode: "CUSTOMER_PICKUP", stage: "READY_FOR_PICKUP", version: 4 };

test("preparation is read directly from DSH and binds the Store, Order, mode, stage and version", async t => {
  let payload = pickup;
  let status = 200;
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, `${origin}/v1/stores/${store}/orders/${order}/preparation`);
    assert.equal(init.method, "GET");
    assert.equal(init.body, undefined);
    assert.equal(init.headers.Authorization, `Bearer ${bearer}`);
    assert.equal(init.redirect, "error");
    calls++;
    return Response.json(payload, { status, headers: { "Cache-Control": "no-store" } });
  });
  for (const valid of [
    pickup,
    { ...pickup, stage: "CREATED", version: 1 },
    { ...pickup, fulfillmentMode: "PARTNER_CAPTAIN", stage: "READY_FOR_STORE_CAPTAIN" },
    { ...pickup, fulfillmentMode: "BTHWANI_CAPTAIN", stage: "READY_FOR_DISPATCH" },
  ]) {
    payload = valid;
    assert.deepEqual(await readOrderPreparation(origin, bearer, store, order), valid);
  }
  for (const invalid of [
    { ...pickup, storeId: "store-b" }, { ...pickup, orderId: order.replace(/1$/, "2") },
    { ...pickup, stage: "READY_FOR_DISPATCH" }, { ...pickup, version: 3 },
    { ...pickup, payment: "COLLECTED" }, { ...pickup, stage: "DELIVERED" },
  ]) {
    payload = invalid;
    await assert.rejects(readOrderPreparation(origin, bearer, store, order), { code: "OWNER_RESPONSE_INVALID" });
  }
  payload = { error: "NOT_FOUND" }; status = 404;
  await assert.rejects(readOrderPreparation(origin, bearer, store, order), { status: 404, code: "NOT_FOUND" });
  await assert.rejects(readOrderPreparation(origin, bearer, "foreign/store", order), { status: 400 });
  await assert.rejects(readOrderPreparation(origin, bearer, store, "checkout-00000000000000000000000000000001"), { status: 400 });
  await assert.rejects(readOrderPreparation("http://example.invalid:3212", bearer, store, order), { status: 503 });
  assert.equal(calls, 11);
});

test("confirmed Order directory binds the active Customer and the owner cursor", async t => {
  const actorId = "customer-a";
  const after = "order-000000000000000000000000000000ff";
  const orders = Array.from({ length: 20 }, (_, index) => ({
    orderId: `order-${(20 - index).toString(16).padStart(32, "0")}`,
    storeId: store,
    confirmedAt: "2026-12-03T12:30:00.000001Z",
  }));
  const valid = { actorId, orders, nextCursor: order };
  let payload = valid;
  let status = 200;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, `${origin}/v1/customers/me/orders?after=${after}`);
    assert.equal(init.headers.Authorization, `Bearer ${bearer}`);
    assert.equal(init.method, "GET");
    return Response.json(payload, { status, headers: { "Cache-Control": "no-store" } });
  });
  assert.deepEqual(await listCurrentCustomerOrders(origin, bearer, actorId, after), valid);
  for (const invalid of [
    { ...valid, actorId: "customer-b" },
    { ...valid, orders: [{ ...orders[0], orderId: after }, ...orders.slice(1)] },
    { ...valid, orders: [orders[0], ...orders] },
    { ...valid, nextCursor: after },
    { ...valid, orders: [{ ...orders[0], payment: "COLLECTED" }, ...orders.slice(1)] },
  ]) {
    payload = invalid;
    await assert.rejects(listCurrentCustomerOrders(origin, bearer, actorId, after), { code: "OWNER_RESPONSE_INVALID" });
  }
  payload = { actorId, orders: [] };
  assert.deepEqual(await listCurrentCustomerOrders(origin, bearer, actorId, after), payload);
  payload = { error: "NOT_FOUND" };
  status = 404;
  await assert.rejects(listCurrentCustomerOrders(origin, bearer, actorId, after), { status: 404, code: "NOT_FOUND" });
});

test("Merchant directory binds the signed-in owner, selected Store and cursor", async t => {
  const actorId = "merchant-a";
  const after = "order-000000000000000000000000000000ff";
  const orders = Array.from({ length: 20 }, (_, i) => ({
    orderId: "order-" + (20 - i).toString(16).padStart(32, "0"),
    storeId: store, confirmedAt: "2026-12-03T12:30:00.000001Z",
  }));
  const valid = { actorId, storeId: store, orders, nextCursor: order };
  let payload = valid;
  let status = 200;
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, origin + "/v1/stores/" + store + "/orders?after=" + after);
    assert.equal(init.headers.Authorization, "Bearer " + bearer);
    assert.equal(init.method, "GET");
    calls++;
    return Response.json(payload, { status, headers: { "Cache-Control": "no-store" } });
  });
  assert.deepEqual(await listCurrentMerchantStoreOrders(origin, bearer, actorId, store, after), valid);
  for (const invalid of [
    { ...valid, actorId: "merchant-b" },
    { ...valid, storeId: "store-b" },
    { ...valid, orders: [{ ...orders[0], storeId: "store-b" }, ...orders.slice(1)] },
    { ...valid, orders: [{ ...orders[0], orderId: after }, ...orders.slice(1)] },
    { ...valid, nextCursor: after },
    { ...valid, payment: "COLLECTED" },
  ]) {
    payload = invalid;
    await assert.rejects(listCurrentMerchantStoreOrders(origin, bearer, actorId, store, after), { code: "OWNER_RESPONSE_INVALID" });
  }
  payload = { actorId, storeId: store, orders: [] };
  assert.deepEqual(await listCurrentMerchantStoreOrders(origin, bearer, actorId, store, after), payload);
  payload = { error: "NOT_FOUND" };
  status = 404;
  await assert.rejects(listCurrentMerchantStoreOrders(origin, bearer, actorId, store, after), { status: 404, code: "NOT_FOUND" });
  await assert.rejects(listCurrentMerchantStoreOrders(origin, bearer, actorId, "foreign/store", after), { status: 400 });
  await assert.rejects(listCurrentMerchantStoreOrders("http://example.invalid:3212", bearer, actorId, store, after), { status: 503 });
  assert.equal(calls, 9);
});


test("Customer and Merchant directories reject pages that violate the owner's descending order", async t => {
  const earlierId = "order-00000000000000000000000000000001";
  const laterId = "order-00000000000000000000000000000002";
  const make = (orderId, confirmedAt) => ({ orderId, storeId: store, confirmedAt });
  const next = [
    make(earlierId, "2026-12-03T13:30:00.000002+01:00"),
    make(laterId, "2026-12-03T12:30:00.000001Z"),
  ];
  let orders = next;
  for (const actorId of ["customer-a", "merchant-a"]) {
    const merchant = actorId === "merchant-a";
    const request = merchant
      ? () => listCurrentMerchantStoreOrders(origin, bearer, actorId, store)
      : () => listCurrentCustomerOrders(origin, bearer, actorId);
    const mock = t.mock.method(globalThis, "fetch", async () => Response.json(
      { actorId, ...(merchant ? { storeId: store } : {}), orders },
      { headers: { "Cache-Control": "no-store" } },
    ));
    orders = next;
    assert.deepEqual((await request()).orders, [make(earlierId, "2026-12-03T12:30:00.000002Z"), next[1]]);
    orders = [...next].reverse();
    await assert.rejects(request(), { code: "OWNER_RESPONSE_INVALID" });
    orders = [make(earlierId, "2026-12-03T12:30:00.100Z"), make(laterId, "2026-12-03T12:30:00.1Z")];
    await assert.rejects(request(), { code: "OWNER_RESPONSE_INVALID" });
    orders.reverse();
    assert.deepEqual((await request()).orders, orders);
    mock.mock.restore();
  }
});

test("order directories publish UTC confirmation times at owner precision and reject out-of-range instants", async t => {
  let confirmedAt;
  t.mock.method(globalThis, "fetch", async url => {
    const merchant = url.includes("/stores/");
    return Response.json({
      actorId: merchant ? "merchant-a" : "customer-a",
      ...(merchant ? { storeId: store } : {}),
      orders: [{ orderId: order, storeId: store, confirmedAt }],
    }, { headers: { "Cache-Control": "no-store" } });
  });
  for (const request of [
    () => listCurrentCustomerOrders(origin, bearer, "customer-a"),
    () => listCurrentMerchantStoreOrders(origin, bearer, "merchant-a", store),
  ]) {
    for (const [wire, utc] of [
      ["2026-12-03T00:30:00.0000020+01:00", "2026-12-02T23:30:00.0000020Z"],
      ["0001-01-01T01:00:00+01:00", "0001-01-01T00:00:00Z"],
      ["9999-12-31T22:59:59.999999-01:00", "9999-12-31T23:59:59.999999Z"],
    ]) {
      confirmedAt = wire;
      assert.equal((await request()).orders[0].confirmedAt, utc);
    }
    for (const wire of ["0000-01-01T00:00:00Z", "0001-01-01T00:59:59+01:00", "9999-12-31T23:00:00-01:00"]) {
      confirmedAt = wire;
      await assert.rejects(request(), { code: "OWNER_RESPONSE_INVALID" }, wire);
    }
  }
});

test("directory boundary comparison admits complete timestamps and retains arbitrary fractional precision", () => {
  const earlierId = "order-00000000000000000000000000000001";
  const laterId = "order-00000000000000000000000000000002";
  const make = (orderId, confirmedAt) => ({ orderId, storeId: store, confirmedAt });
  const zeroes = "0".repeat(32768);
  const earlier = make(laterId, "2026-12-03T12:30:00Z");
  const later = make(earlierId, "2026-12-03T13:30:00." + zeroes + "1+01:00");
  assert.equal(orderDirectoryEntryPrecedes(later, earlier), true);
  assert.equal(orderDirectoryEntryPrecedes(earlier, later), false);
  const equal = make(earlierId, "2026-12-03T12:30:00." + zeroes + "Z");
  assert.equal(orderDirectoryEntryPrecedes(earlier, equal), true);
  const malformed = make(laterId, "2026-12-03T12:30:01.lettersZ");
  assert.equal(orderDirectoryEntryPrecedes(malformed, earlier), false);
});


test("Customer browser orders use distinct exact grants and never deliver another family", async t => {
  const identity = "http://identity.bthwani.localhost:3211";
  const dsh = "http://dsh.bthwani.localhost:3212";
  const familyId = "12345678-1234-4234-8234-123456789abc";
  const successor = "12345678-1234-4234-8234-123456789abd";
  const actorId = "customer-a";
  const grant = Buffer.alloc(68, 7).toString("base64url");
  const session = { actorId, role: "customer", sessionExpiresAt: new Date(Date.now() + 60000).toISOString() };
  const previousLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://customer.bthwani.localhost:8081" } });
  t.after(() => previousLocation ? Object.defineProperty(globalThis, "location", previousLocation) : Reflect.deleteProperty(globalThis, "location"));
  let family = familyId, replaceAfter = false, denied = false, reads = 0;
  const calls = [], operations = [];
  const reply = (value, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === identity + "/v1/browser/sessions/current") {
      reads++;
      return reply({ enabled: true, renewalRequired: false, session, familyId: family });
    }
    if (url === identity + "/v1/browser/sessions/owner-grant") {
      operations.push(init.headers["X-Bthwani-Owner-Operation"]);
      assert.equal(init.headers["X-Session-Context"], "customer:" + actorId + ":" + familyId);
      return reply({ grant, expiresAt: new Date(Date.now() + 15000).toISOString() });
    }
    assert.equal(init.method, "GET");
    assert.equal(init.credentials, "omit");
    assert.equal(init.headers.Authorization, "Bearer " + grant);
    assert.equal(init.body, undefined);
    calls.push(url);
    if (replaceAfter) family = successor;
    if (denied) return reply({ error: "NOT_FOUND" }, 404);
    return reply(url.includes("/preparation") ? pickup : { actorId, orders: [] });
  });
  const input = { ...session, familyId };
  const orders = createBrowserCustomerOrders(identity, dsh, input);
  // A mutable caller cannot retarget the initiating family.
  Object.assign(input, { actorId: "customer-b", familyId: successor, sessionExpiresAt: new Date(Date.now()+120000).toISOString() });
  const signal = new AbortController().signal;
  assert.deepEqual((await orders.list(signal)).value, { actorId, orders: [] });
  assert.deepEqual((await orders.preparation(signal, store, order)).value, pickup);
  assert.deepEqual(operations, ["listCurrentCustomerOrders", "readOrderPreparation"]);
  assert.deepEqual(calls, [dsh + "/v1/customers/me/orders", dsh + "/v1/stores/" + store + "/orders/" + order + "/preparation"]);
  assert.equal(reads, 4);
  assert.throws(() => orders.list(signal, "invalid"), { status: 400 });
  assert.throws(() => orders.preparation(signal, "foreign/store", order), { status: 400 });
  assert.throws(() => createBrowserCustomerOrders(identity, dsh, { ...session, familyId, role: "captain" }), { status: 401 });
  assert.equal(calls.length, 2);
  denied = true;
  await assert.rejects(orders.preparation(signal, store, order), { status: 404, code: "NOT_FOUND" });
  assert.equal(reads, 6);
  denied = false;
  replaceAfter = true;
  await assert.rejects(orders.list(signal, order), { code: "SESSION_CONTEXT_CHANGED" });
  assert.equal(calls.length, 4);
  await assert.rejects(orders.list(signal), { code: "SESSION_CONTEXT_CHANGED" });
  assert.equal(calls.length, 4);
});

test("Operator preparation uses the same scoped projection and exact Operations grant", async t => {
  const identity="http://identity.bthwani.localhost:3211",dsh="http://dsh.bthwani.localhost:3212";
  const actorId="operator-a",familyId="12345678-1234-4234-8234-123456789abc";
  const session={actorId,role:"operator",sessionExpiresAt:new Date(Date.now()+60000).toISOString()};
  const previousLocation=Object.getOwnPropertyDescriptor(globalThis,"location");
  Object.defineProperty(globalThis,"location",{configurable:true,value:{origin:"http://localhost:13000"}});
  t.after(()=>previousLocation?Object.defineProperty(globalThis,"location",previousLocation):Reflect.deleteProperty(globalThis,"location"));
  const grant=Buffer.alloc(68,7).toString("base64url"), signal=AbortSignal.timeout(5000);
  const read=createBrowserOperatorOrderPreparation(identity,dsh,{...session,familyId});
  let family=familyId,mode="ok",calls=0;
  const reply=(value,status=200)=>Response.json(value,{status,headers:{"Cache-Control":"no-store"}});
  t.mock.method(globalThis,"fetch",async(url,init)=>{
    if(url===identity+"/v1/browser/sessions/current")return reply({enabled:true,renewalRequired:false,session,familyId:family});
    if(url===identity+"/v1/browser/sessions/owner-grant"){
      assert.equal(init.headers["X-Bthwani-Owner-Operation"],"readOrderPreparation");
      assert.equal(init.headers["X-Session-Context"],"operator:"+actorId+":"+familyId);
      if(mode==="deny")return reply({error:"FORBIDDEN"},403);
      return reply({grant,expiresAt:new Date(Date.now()+15000).toISOString()});
    }
    assert.equal(url,dsh+"/v1/stores/"+store+"/orders/"+order+"/preparation");
    assert.equal(init.method,"GET");assert.equal(init.credentials,"omit");assert.equal(init.body,undefined);
    assert.equal(init.headers.Authorization,"Bearer "+grant);calls++;
    if(mode==="replace")family="12345678-1234-4234-8234-123456789abd";
    if(mode==="absent")return reply({error:"NOT_FOUND"},404);
    return reply(pickup);
  });
  assert.deepEqual((await read(signal,store,order)).value,pickup);
  mode="deny";await assert.rejects(read(signal,store,order),{status:403});assert.equal(calls,1);
  mode="absent";await assert.rejects(read(signal,store,order),{status:404,code:"NOT_FOUND"});
  mode="replace";await assert.rejects(read(signal,store,order),{code:"SESSION_CONTEXT_CHANGED"});
  await assert.rejects(read(signal,store,order),{code:"SESSION_CONTEXT_CHANGED"});assert.equal(calls,3);
});


test("stage target reads bind the mode, stage, exact version and approved evidence", async t => {
  const selector = { fulfillmentMode: "CUSTOMER_PICKUP", stage: "READY_FOR_PICKUP" };
  const absent = { ...selector, version: 0 };
  const approved = { ...selector, version: 3, targetMinutes: 25, warningMinutes: 5, approvedBy: "operator-a", reason: "approved policy", effectiveAt: "2026-12-03T12:30:00.000001Z" };
  const path = origin + "/v1/operators/order-stage-targets/CUSTOMER_PICKUP/READY_FOR_PICKUP";
  let payload = absent, urlExpected = path, calls = 0, status = 200;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, urlExpected);
    assert.equal(init.headers.Authorization, "Bearer " + bearer);
    assert.equal(init.method, "GET");
    assert.equal(init.body, undefined);
    calls++;
    return Response.json(payload, {status, headers: {"Cache-Control":"no-store"}});
  });
  assert.deepEqual(await readOrderStageTarget(origin, bearer, selector.fulfillmentMode, selector.stage), absent);
  payload = approved; urlExpected = path + "?version=3";
  const read = () => readOrderStageTarget(origin, bearer, selector.fulfillmentMode, selector.stage, 3);
  const value = await read();
  assert.deepEqual(value, approved);
  assert(Object.isFrozen(value));
  for (const invalid of [absent, {...approved, version: 2}, {...approved, stage:"READY_FOR_DISPATCH"},
    {...approved, fulfillmentMode:"PARTNER_CAPTAIN"}, {...approved, warningMinutes:25},
    {...approved, targetMinutes:1441}, {...approved, approvedBy:""}, {...approved, reason:" trailing "},
    {...approved, effectiveAt:"2026-02-30T00:00:00Z"}, {...approved, extra:true}]) {
    payload = invalid;
    await assert.rejects(read(), {code:"OWNER_RESPONSE_INVALID"});
  }
  const before = calls;
  for (const version of [0,-1,1.2,NaN,Number.MAX_SAFE_INTEGER+1]) {
    await assert.rejects(readOrderStageTarget(origin,bearer,selector.fulfillmentMode,selector.stage,version),{status:400});
  }
  await assert.rejects(readOrderStageTarget(origin,bearer,selector.fulfillmentMode,"READY_FOR_DISPATCH"),{status:400});
  assert.equal(calls,before);
  status=404;payload={error:"NOT_FOUND"};
  await assert.rejects(read(),{status:404,code:"NOT_FOUND"});
});

test("stage targets use only the current Operator's exact browser read grant", async t => {
  const identity="http://identity.bthwani.localhost:3211", dsh="http://dsh.bthwani.localhost:3212";
  const actorId="operator-a", familyId="12345678-1234-4234-8234-123456789abc";
  const session={actorId,role:"operator",sessionExpiresAt:new Date(Date.now()+60000).toISOString()};
  const previousLocation=Object.getOwnPropertyDescriptor(globalThis,"location");
  Object.defineProperty(globalThis,"location",{configurable:true,value:{origin:"http://localhost:13000"}});
  t.after(()=>previousLocation?Object.defineProperty(globalThis,"location",previousLocation):Reflect.deleteProperty(globalThis,"location"));
  const grant=Buffer.alloc(68,7).toString("base64url"), signal=AbortSignal.timeout(5000);
  const read=createBrowserOperatorOrderStageTarget(identity,dsh,{...session,familyId});
  let family=familyId, action="ok", calls=0;
  const absent={fulfillmentMode:"CUSTOMER_PICKUP",stage:"CREATED",version:0};
  const reply=(value,status=200)=>Response.json(value,{status,headers:{"Cache-Control":"no-store"}});
  t.mock.method(globalThis,"fetch",async(url,init)=>{
    if(url===identity+"/v1/browser/sessions/current")return reply({enabled:true,renewalRequired:false,session,familyId:family});
    if(url===identity+"/v1/browser/sessions/owner-grant"){
      assert.equal(init.headers["X-Bthwani-Owner-Operation"],"readOrderStageTarget");
      assert.equal(init.headers["X-Session-Context"],"operator:"+actorId+":"+familyId);
      if(action==="deny")return reply({error:"FORBIDDEN"},403);
      return reply({grant,expiresAt:new Date(Date.now()+15000).toISOString()});
    }
    assert.equal(url,dsh+"/v1/operators/order-stage-targets/CUSTOMER_PICKUP/CREATED");
    assert.equal(init.method,"GET");assert.equal(init.credentials,"omit");assert.equal(init.body,undefined);
    assert.equal(init.headers.Authorization,"Bearer "+grant);calls++;
    if(action==="replace")family="12345678-1234-4234-8234-123456789abd";
    return reply(absent);
  });
  assert.deepEqual((await read(signal,"CUSTOMER_PICKUP","CREATED")).value,absent);
  assert.throws(()=>read(signal,"CUSTOMER_PICKUP","READY_FOR_DISPATCH"),{status:400});
  action="deny";await assert.rejects(read(signal,"CUSTOMER_PICKUP","CREATED"),{status:403});assert.equal(calls,1);
  action="replace";await assert.rejects(read(signal,"CUSTOMER_PICKUP","CREATED"),{code:"SESSION_CONTEXT_CHANGED"});
  await assert.rejects(read(signal,"CUSTOMER_PICKUP","CREATED"),{code:"SESSION_CONTEXT_CHANGED"});assert.equal(calls,2);
});

test("DSH refusal evidence preserves admitted wire facts and only narrows its settled bound", async t => {
  const bound = Date.now() + 60000;
  let payload = { error: "NOT_FOUND" };
  let status = 404;
  t.mock.method(globalThis, "fetch", async () => Response.json(payload, { status, headers: { "Cache-Control": "no-store" } }));
  await assert.rejects(readOrderPreparation(origin, bearer, store, order), raw => {
    assert.equal(raw.settledExpiresAt, undefined);
    assert.equal(settleDshOwnerRefusal(raw, NaN), undefined);
    assert.equal(settleDshOwnerRefusal(raw, -1), undefined);
    raw.status = 403;
    raw.code = "FORBIDDEN";
    const settled = settleDshOwnerRefusal(raw, bound);
    assert.equal(settled.status, 404);
    assert.equal(settled.code, "NOT_FOUND");
    assert.equal(settled.settledExpiresAt, bound);
    assert.equal(settleDshOwnerRefusal(settled, bound + 1000).settledExpiresAt, bound);
    assert.equal(settleDshOwnerRefusal(settled, bound - 1000).settledExpiresAt, bound - 1000);
    assert.throws(() => { settled.settledExpiresAt = bound + 1000; }, TypeError);
    return true;
  });
  await assert.rejects(readOrderPreparation(origin, bearer, "foreign/store", order), raw => {
    assert.equal(settleDshOwnerRefusal(raw, bound), undefined);
    return true;
  });
  payload = { error: "NOT_FOUND", extra: true };
  await assert.rejects(readOrderPreparation(origin, bearer, store, order), raw => {
    assert.equal(settleDshOwnerRefusal(raw, bound), undefined);
    return true;
  });
  status = 503; payload = { error: "OWNER_UNAVAILABLE" };
  await assert.rejects(readOrderPreparation(origin, bearer, store, order), raw => {
    assert.equal(settleDshOwnerRefusal(raw, bound), undefined);
    return true;
  });
});
