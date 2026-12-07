import assert from "node:assert/strict";
import { test } from "node:test";
import { isCityStoreOperationalPolicyHistoryPage, listCityStoreOperationalPolicyHistory } from "./city-policies.ts";

const origin = "http://127.0.0.1:33222";
const bearer = Buffer.alloc(32, 9).toString("base64url");
const policy = { cityId: "sanaa", version: 3, maxPauseSeconds: 900,
  maxPreparationMinutes: 40, changedByActor: "operator-a",
  changeReason: "Reviewed limits", updatedAt: "2026-11-23T12:00:00Z" };
const page = { cityId: "sanaa", entries: [policy, { ...policy, version: 2 }], nextBeforeVersion: "2" };

test("operational read admits only exact verified absence, never a zero-valued policy", async t => {
  const { getCityStoreOperationalPolicy } = await import("./city-policies.ts");
  let body = { cityId: "sanaa", version: 0 };
  let status = 200;
  t.mock.method(globalThis, "fetch", async () => Response.json(body, { status, headers: { "Cache-Control": "no-store" } }));
  assert.deepEqual(await getCityStoreOperationalPolicy(origin, "sanaa", bearer), body);
  for (const bad of [{ ...body, maxPauseSeconds: 0 }, { ...body, cityId: "aden" }, { ...policy, version: 0 }]) {
    body = bad;
    await assert.rejects(getCityStoreOperationalPolicy(origin, "sanaa", bearer));
  }
  body = { code: "OPERATIONAL_POLICY_UNAVAILABLE" };
  status = 503;
  await assert.rejects(getCityStoreOperationalPolicy(origin, "sanaa", bearer), { status: 503 });
  assert.equal(isCityStoreOperationalPolicyHistoryPage({ cityId: "sanaa", entries: [{ cityId: "sanaa", version: 0 }] }, "sanaa", 2), false);
});

test("city history verifies city, descending versions, exact cursor and allowed fields", () => {
  assert.equal(isCityStoreOperationalPolicyHistoryPage(page, "sanaa", 2), true);
  assert.equal(isCityStoreOperationalPolicyHistoryPage(page, "sanaa", 2, "4"), true);
  for (const data of [
    { ...page, cityId: "aden" }, { ...page, nextBeforeVersion: "1" },
    { ...page, entries: [policy, policy] }, { ...page, entries: [{ ...policy, cityId: "aden" }] },
    { ...page, entries: [{ ...policy, maxPauseSeconds: -1 }] },
    { ...page, entries: [{ ...policy, ownerId: "unexpected" }] },
    { ...page, entries: [{ ...policy, version: Number.MAX_SAFE_INTEGER + 1 }] },
  ]) assert.equal(isCityStoreOperationalPolicyHistoryPage(data, "sanaa", 2), false);
  assert.equal(isCityStoreOperationalPolicyHistoryPage(page, "sanaa", 2, "3"), false);
  assert.equal(isCityStoreOperationalPolicyHistoryPage(page, "sanaa", 2, "9007199254740992"), false);
  assert.equal(isCityStoreOperationalPolicyHistoryPage({ cityId: "sanaa", entries: [] }, "sanaa", 2), true);
});

test("city history reads only the canonical scoped, authenticated GET", async t => {
  const spy = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, origin + "/v1/operators/cities/sanaa/store-availability-policy/history?limit=2&beforeVersion=4");
    assert.equal(init.method, "GET");
    assert.equal(init.cache, "no-store");
    assert.equal(init.headers.Authorization, "Bearer " + bearer);
    return Response.json(page, { headers: { "Cache-Control": "no-store" } });
  });
  assert.deepEqual(await listCityStoreOperationalPolicyHistory(origin, "sanaa", bearer, 2, "4"), page);
  await assert.rejects(listCityStoreOperationalPolicyHistory(origin, "sanaa", bearer, 2, "9007199254740992"), { status: 400 });
  await assert.rejects(listCityStoreOperationalPolicyHistory(origin, "../aden", bearer), { status: 400 });
  assert.equal(spy.mock.callCount(), 1);
});

test("city history refuses mismatched owner responses and revoked permissions", async t => {
  const spy = t.mock.method(globalThis, "fetch", async () => Response.json({ ...page, cityId: "aden" }, { headers: { "Cache-Control": "no-store" } }));
  await assert.rejects(listCityStoreOperationalPolicyHistory(origin, "sanaa", bearer, 2), { status: 502 });
  spy.mock.mockImplementation(async () => Response.json({ code: "STORE_OPERATION_FORBIDDEN" }, { status: 403, headers: { "Cache-Control": "no-store" } }));
  await assert.rejects(listCityStoreOperationalPolicyHistory(origin, "sanaa", bearer, 2), { status: 403 });
});

test("delivery policy SDK binds owner path, rejects foreign and malformed evidence", async t => {
  const { getCityDeliveryPolicy } = await import("./city-policies.ts");
  const good = { cityId:"sanaa", version:2, radiusMetres:30000, updatedAt:"2026-11-24T05:00:00Z" };
  let body = good;
  const fetch = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(String(url), "http://127.0.0.1:3202/v1/operators/cities/sanaa/delivery-policy");
    assert.equal(init.method, "GET");
    assert.equal(init.cache, "no-store");
    assert.equal(init.redirect, "error");
    return Response.json(body, { headers: { "Cache-Control": "no-store" } });
  });
  assert.deepEqual(await getCityDeliveryPolicy("http://127.0.0.1:3202","sanaa",bearer),good);
  for (const bad of [{...good,cityId:"aden"}, {...good,version:0}, {...good,radiusMetres:-1}, {...good,updatedAt:"bad"}, {...good,unexpected:true}]) {
    body=bad;
    await assert.rejects(getCityDeliveryPolicy("http://127.0.0.1:3202","sanaa",bearer));
  }
  const count=fetch.mock.callCount();
  await assert.rejects(getCityDeliveryPolicy("http://127.0.0.1:3202","../aden",bearer));
  assert.equal(fetch.mock.callCount(),count);
});

test("delivery preview sends only scoped proposed inputs and refuses stale or payable responses", async t => {
  const { previewCityDeliveryPolicy, isCityDeliveryPolicy } = await import("./city-policies.ts");
  const input = { expectedVersion: 3, radiusMetres: 20000, distanceMetres: 2001,
    distanceBands: [{upToMeters:2000, ratePerKmMinor:300},{upToMeters:null, ratePerKmMinor:200}] };
  const good = {cityId:"sanaa",version:3,radiusMetres:20000,distanceMetres:2001,feeYer:"601",payable:false};
  const policy = {cityId:"sanaa",version:3,radiusMetres:20000,updatedAt:"2026-11-24T05:00:00Z",distanceBands:input.distanceBands};
  assert.ok(isCityDeliveryPolicy(policy,"sanaa"));
  assert.ok(!isCityDeliveryPolicy({...policy,distanceBands:[{upToMeters:null,ratePerKmMinor:0}]},"sanaa"));
  let response = good;
  const spy = t.mock.method(globalThis,"fetch",async (url, init) => {
    assert.equal(String(url), origin + "/v1/operators/cities/sanaa/delivery-policy/preview");
    assert.equal(init.method,"POST");
    assert.equal(init.headers.Authorization,"Bearer " + bearer);
    assert.deepEqual(JSON.parse(init.body),input);
    return Response.json(response,{headers:{"Cache-Control":"no-store"}});
  });
  assert.deepEqual(await previewCityDeliveryPolicy(origin,"sanaa",bearer,input),good);
  for(const bad of [{...good,version:2},{...good,cityId:"aden"},{...good,payable:true},{...good,radiusMetres:1},{...good,feeYer:"-1"}]){
    response=bad;
    await assert.rejects(previewCityDeliveryPolicy(origin,"sanaa",bearer,input),{status:502});
  }
  const calls=spy.mock.callCount();
  await assert.rejects(previewCityDeliveryPolicy(origin,"sanaa",bearer,{...input,distanceMetres:20001}),{status:400});
  await assert.rejects(previewCityDeliveryPolicy(origin,"sanaa",bearer,{...input,distanceBands:[{upToMeters:2000,ratePerKmMinor:300}]}),{status:400});
  assert.equal(spy.mock.callCount(),calls);
});

test("an active city without a delivery policy is explicit and admits only deliberate version zero provisioning",async t=>{
  const { getCityDeliveryPolicy, isCityDeliveryPolicyChange, isCityDeliveryPolicyPreviewInput }=await import("./city-policies.ts");
  const absent={cityId:"sanaa",version:0};
  let value=absent;
  t.mock.method(globalThis,"fetch",async()=>Response.json(value,{headers:{"Cache-Control":"no-store"}}));
  assert.deepEqual(await getCityDeliveryPolicy(origin,"sanaa",bearer),absent);
  value={...absent,radiusMetres:30000};
  await assert.rejects(getCityDeliveryPolicy(origin,"sanaa",bearer),{status:502});
  const change={operationId:"initial-delivery-1",expectedVersion:0,radiusMetres:20000,distanceBands:[{upToMeters:null,ratePerKmMinor:100}],reason:"Synthetic terms"};
  assert.equal(isCityDeliveryPolicyChange(change),true);
  assert.equal(isCityDeliveryPolicyPreviewInput({expectedVersion:0,radiusMetres:20000,distanceMetres:1000,distanceBands:change.distanceBands}),true);
});

test("store operational receipt compares exactly the Go owner normalized reason", async t => {
  const { replaceCityStoreOperationalPolicy } = await import("./city-policies.ts");
  const input = { operationId:"city-store-002",expectedVersion:2,maxPauseSeconds:900,maxPreparationMinutes:40,
    reason:"\u0085\uFEFFReviewed limits\u0085" };
  const receipt = { policy:{ ...policy, changeReason:"\uFEFFReviewed limits" }, replay:false };
  t.mock.method(globalThis,"fetch",async()=>Response.json(receipt,{headers:{"Cache-Control":"no-store"}}));
  assert.deepEqual(await replaceCityStoreOperationalPolicy(origin,"sanaa",bearer,input),receipt);
});
test("malformed operational, delivery and fulfillment submissions fail before dispatch", async t => {
  const api=await import("./city-policies.ts");
  const fetch=t.mock.method(globalThis,"fetch",async()=>{throw new Error("must not dispatch");});
  const store={operationId:"city-store-001",expectedVersion:1,maxPauseSeconds:900,maxPreparationMinutes:30,reason:"reviewed"};
  const delivery={operationId:"city-delivery-001",expectedVersion:1,radiusMetres:20000,distanceBands:[{upToMeters:null,ratePerKmMinor:100}],reason:"reviewed"};
  const preview={expectedVersion:1,radiusMetres:20000,distanceMetres:1000,distanceBands:delivery.distanceBands};
  const fulfillment={operationId:"city-fulfillment-001",expectedVersion:0,allowedModes:["CUSTOMER_PICKUP"],reason:"reviewed"};
  for(const input of [null,{...store,extra:true},{...store,maxPreparationMinutes:1441},{...store,reason:"\u0085"}])
    await assert.rejects(api.replaceCityStoreOperationalPolicy(origin,"sanaa",bearer,input),{status:400,code:"INVALID_OPERATIONAL_CHANGE"});
  await assert.rejects(api.getCityStoreOperationalPolicy(origin,"../aden",bearer),{status:0,code:"CITY_ID_INVALID"});
  await assert.rejects(api.replaceCityStoreOperationalPolicy(origin,"../aden",bearer,store),{status:0,code:"CITY_ID_INVALID"});
  for(const input of [null,{...delivery,extra:true},{...delivery,radiusMetres:0},{...delivery,distanceBands:[]},
    {...delivery,distanceBands:[null]},{...delivery,distanceBands:[{upToMeters:0,ratePerKmMinor:100},{upToMeters:null,ratePerKmMinor:100}]},
    {...delivery,reason:"\u0085"}]){
    assert.equal(api.isCityDeliveryPolicyChange(input),false);
    await assert.rejects(api.replaceCityDeliveryPolicy(origin,"sanaa",bearer,input),{status:400,code:"INVALID_OPERATIONAL_CHANGE"});
  }
  assert.equal(api.isCityDeliveryPolicyPreviewInput({...preview,extra:true}),false);
  assert.equal(api.isCityFulfillmentPolicyChange(fulfillment),true);
  assert.equal(api.isCityFulfillmentPolicyChange({...fulfillment,extra:true}),false);
  await assert.rejects(api.getCityFulfillmentPolicy(origin,"sanaa","INVALID",bearer),{status:400,code:"INVALID_OPERATIONAL_CHANGE"});
  await assert.rejects(api.getCityFulfillmentPolicy(origin,"../aden","DIRECT",bearer),{status:400,code:"INVALID_OPERATIONAL_CHANGE"});
  assert.equal(fetch.mock.callCount(),0);
});

test("operational command admission rejects accessors and serializer substitution and captures a detached exact command", async t => {
  const { replaceCityStoreOperationalPolicy } = await import("./city-policies.ts");
  const change = { operationId: "operational-change-1", expectedVersion: 2, maxPauseSeconds: 900, maxPreparationMinutes: 40, reason: "Reviewed limits" };
  let accessed = 0;
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("must not dispatch"); });
  for (const invalid of [
    { ...change, get reason() { accessed++; return change.reason; } },
    { ...change, toJSON() { return { ...change, operationId: "another-operation" }; } },
    Object.defineProperty({ ...change }, "reason", { enumerable: false }),
    { ...change, [Symbol("unexpected")]: true },
  ]) await assert.rejects(replaceCityStoreOperationalPolicy(origin, "sanaa", bearer, invalid),
    { status: 400, code: "INVALID_OPERATIONAL_CHANGE" });
  assert.equal(accessed, 0);
  assert.equal(fetch.mock.callCount(), 0);
  const admitted = { ...change };
  fetch.mock.mockImplementation(async (_url, init) => {
    assert.deepEqual(JSON.parse(init.body), change);
    admitted.reason = "mutated after dispatch";
    return Response.json({ policy, replay: true }, { headers: { "Cache-Control": "no-store" } });
  });
  assert.deepEqual(await replaceCityStoreOperationalPolicy(origin, "sanaa", bearer, admitted), { policy, replay: true });
});

test("all city policy operations reject coercible scope and cursor values before transport", async t => {
  const api = await import("./city-policies.ts");
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("must not dispatch"); });
  let coercions = 0;
  const deceptive = { toString() { coercions++; return "sanaa"; } };
  const store = {operationId:"city-store-001",expectedVersion:1,maxPauseSeconds:900,maxPreparationMinutes:30,reason:"reviewed"};
  const delivery = {operationId:"city-delivery-001",expectedVersion:1,radiusMetres:20000,distanceBands:[{upToMeters:null,ratePerKmMinor:100}],reason:"reviewed"};
  const preview = {expectedVersion:1,radiusMetres:20000,distanceMetres:1000,distanceBands:delivery.distanceBands};
  const fulfillment = {operationId:"city-fulfillment-001",expectedVersion:0,allowedModes:["CUSTOMER_PICKUP"],reason:"reviewed"};
  const operations = [
    [city => api.getCityStoreOperationalPolicy(origin,city,bearer), {status:0,code:"CITY_ID_INVALID"}],
    [city => api.replaceCityStoreOperationalPolicy(origin,city,bearer,store), {status:0,code:"CITY_ID_INVALID"}],
    [city => api.getCityDeliveryPolicy(origin,city,bearer), {code:"CITY_ID_INVALID"}],
    [city => api.listCityStoreOperationalPolicyHistory(origin,city,bearer), {status:400,code:"INVALID_OPERATIONAL_CHANGE"}],
    [city => api.replaceCityDeliveryPolicy(origin,city,bearer,delivery), {status:400,code:"INVALID_OPERATIONAL_CHANGE"}],
    [city => api.previewCityDeliveryPolicy(origin,city,bearer,preview), {status:400,code:"INVALID_OPERATIONAL_CHANGE"}],
    [city => api.getCityFulfillmentPolicy(origin,city,"DIRECT",bearer), {status:400,code:"INVALID_OPERATIONAL_CHANGE"}],
    [city => api.replaceCityFulfillmentPolicy(origin,city,"DIRECT",bearer,fulfillment), {status:400,code:"INVALID_OPERATIONAL_CHANGE"}],
  ];
  for (const city of [["sanaa"], new String("sanaa"), deceptive, null, Symbol("sanaa"), "bad scope"]) {
    for (const [operation,error] of operations) await assert.rejects(operation(city),error);
  }
  for (const cursor of [4, ["4"], new String("4"), {toString(){coercions++;return "4";}}, Symbol("4")]) {
    await assert.rejects(api.listCityStoreOperationalPolicyHistory(origin,"sanaa",bearer,2,cursor),{status:400,code:"INVALID_OPERATIONAL_CHANGE"});
    assert.equal(api.isCityStoreOperationalPolicyHistoryPage(page,"sanaa",2,cursor),false);
  }
  assert.equal(api.isCityStoreOperationalPolicyHistoryPage({cityId:"bad scope",entries:[]},"bad scope",2),false);
  assert.equal(api.isCityDeliveryPolicyState({cityId:"bad scope",version:0},"bad scope"),false);
  assert.equal(api.isCityDeliveryPolicy({cityId:"bad scope",version:2,radiusMetres:30000,updatedAt:policy.updatedAt},"bad scope"),false);
  assert.equal(api.isCityDeliveryPolicyPreview({cityId:"bad scope",version:1,radiusMetres:20000,distanceMetres:1000,feeYer:"100",payable:false},"bad scope",preview),false);
  assert.equal(fetch.mock.callCount(),0);
  assert.equal(coercions,0);
});

test("all city command inputs admit only own enumerable data fields without invoking accessors", async t => {
  const api = await import("./city-policies.ts");
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("must not dispatch"); });
  let invoked = 0;
  const bands = [{ upToMeters: null, ratePerKmMinor: 100 }];
  const delivery = { operationId: "city-delivery-001", expectedVersion: 1, radiusMetres: 20000, distanceBands: bands, reason: "reviewed" };
  const preview = { expectedVersion: 1, radiusMetres: 20000, distanceMetres: 1000, distanceBands: bands };
  const fulfillment = { operationId: "city-fulfillment-001", expectedVersion: 0, allowedModes: ["CUSTOMER_PICKUP"], reason: "reviewed" };
  const accessor = (value, key) => Object.defineProperty({ ...value }, key, {
    enumerable: true, get() { invoked++; return value[key]; },
  });
  const indexed = value => Object.defineProperty([...value], "0", {
    enumerable: true, get() { invoked++; return value[0]; },
  });
  const cases = [
    [api.isCityDeliveryPolicyChange, input => api.replaceCityDeliveryPolicy(origin, "sanaa", bearer, input),
      [Object.assign(Object.create({ toJSON() { invoked++; return delivery; } }), delivery), accessor(delivery, "reason"), {...delivery, distanceBands: Object.assign(Object.create(Array.prototype), bands)}, {...delivery, distanceBands: indexed(bands)}, {...delivery, distanceBands: [accessor(bands[0], "ratePerKmMinor")]}, {...delivery, [Symbol("extra")]: true}]],
    [api.isCityDeliveryPolicyPreviewInput, input => api.previewCityDeliveryPolicy(origin, "sanaa", bearer, input),
      [Object.assign(Object.create({ toJSON() { invoked++; return preview; } }), preview), accessor(preview, "distanceMetres"), {...preview, distanceBands: indexed(bands)}, {...preview, distanceBands: [accessor(bands[0], "upToMeters")]}]],
    [api.isCityFulfillmentPolicyChange, input => api.replaceCityFulfillmentPolicy(origin, "sanaa", "DIRECT", bearer, input),
      [Object.assign(Object.create({ toJSON() { invoked++; return fulfillment; } }), fulfillment), {...fulfillment, allowedModes: Object.setPrototypeOf([...fulfillment.allowedModes], Object.create(Array.prototype))}, accessor(fulfillment, "reason"), {...fulfillment, allowedModes: indexed(fulfillment.allowedModes)}, {...fulfillment, [Symbol("extra")]: true}]],
  ];
  for (const [valid, send, inputs] of cases) {
    for (const input of inputs) {
      assert.equal(valid(input), false);
      await assert.rejects(send(input), { status: 400, code: "INVALID_OPERATIONAL_CHANGE" });
    }
  }
  assert.equal(invoked, 0);
  assert.equal(fetch.mock.callCount(), 0);
});

test("operational history rejects executable rows, sparse lists and hidden fields", () => {
  let evaluated=0;
  const bad=Object.defineProperty({...policy},"version",{enumerable:true,get(){evaluated++;return 3;}});
  for(const entries of [[bad],new Array(1),Object.assign([policy],{extra:1}),[Object.assign(Object.create({}),policy)]]) {
    assert.equal(isCityStoreOperationalPolicyHistoryPage({cityId:"sanaa",entries},"sanaa",10),false);
  }
  assert.equal(evaluated,0);
});

test("policy reason admission rejects unpersistable NUL across owner commands and operational evidence", async () => {
  const api = await import("./city-policies.ts");
  const { prepareOperatorStoreRegistrationChange } = await import("./operator-store-registration-policy.ts");
  const store = {operationId:"city-store-001",expectedVersion:1,maxPauseSeconds:900,maxPreparationMinutes:30};
  const delivery = {operationId:"city-delivery-001",expectedVersion:1,radiusMetres:20000,distanceBands:[{upToMeters:null,ratePerKmMinor:100}]};
  const fulfillment = {operationId:"city-fulfillment-001",expectedVersion:1,allowedModes:["CUSTOMER_PICKUP"]};
  const registration = {operationId:"registration-001",expectedVersion:1,enabled:true,termsVersion:"terms-1",termsText:"terms"};
  const variants = [[api.prepareCityStoreOperationalPolicyChange,store,false],[api.prepareCityDeliveryPolicyChange,delivery,false],
    [api.prepareCityFulfillmentPolicyChange,fulfillment,true],[prepareOperatorStoreRegistrationChange,registration,true]];
  for (const [prepare,input,strict] of variants) {
    for (const invalid of ["\u0000","review\u0000reason","\u0085 \t","😀".repeat(301),"\ud800"]) {
      assert.throws(()=>prepare({...input,reason:invalid}),{status:400});
    }
    for(const reason of ["review","\u0085review\t","😀".repeat(300)]) assert.equal(prepare({...input,reason}).reason,reason);
    if(strict) assert.throws(()=>prepare({...input,reason:"review\nreason"}),{status:400});
    else assert.equal(prepare({...input,reason:"review\nreason"}).reason,"review\nreason");
  }
  assert.equal(api.isCityStoreOperationalPolicy({...policy,changeReason:"review\u0000reason"},"sanaa"),false);
});
