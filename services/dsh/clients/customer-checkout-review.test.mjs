import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import YAML from "yaml";
import { parseCustomerCheckoutReview, reviewCurrentCustomerCheckout, validCustomerCheckoutReviewInput } from "./customer-checkout-review.ts";

const input = { expectedCartVersion: 4, salesChannel: "DIRECT", recipientPurpose: "SELF", fulfillmentMode: "CUSTOMER_PICKUP" };
const result = { actorId: "customer-a", storeId: "store-a", cartVersion: 4,
  salesChannel: "DIRECT", recipientPurpose: "SELF", fulfillmentMode: "CUSTOMER_PICKUP",
  merchandise: { actorId: "customer-a", storeId: "store-a", cartVersion: 4,
    lines: [{ offerId: "offer-a", variantId: "variant-a", quantity: 2, unitYer: "550", lineTotalYer: "1100" }],
    merchandiseSubtotalYer: "1100", checkoutReady: false },
  storeSchedule: { status: "OPEN_BY_SCHEDULE", version: 3 },
  cityFulfillmentPolicy: { storeRelation: "DIRECT", status: "UNCONFIGURED" },
  checkoutReady: false, blockers: ["FULFILLMENT_MODE_NOT_ADMITTED", "PAYABLE_QUOTE_NOT_AVAILABLE", "PAYMENT_ALLOCATION_NOT_AVAILABLE"] };
const origin = "http://127.0.0.1:3202";
const bearer = Buffer.alloc(32, 14).toString("base64url");
const read = (value, signal, store = "store-a") => reviewCurrentCustomerCheckout(origin, bearer, "customer-a", store, value, signal);
const json = value => Response.json(value, { headers: { "Cache-Control": "no-store" } });

test("required request fields must be own wire fields", async t => {
  const { salesChannel, ...rest } = input;
  const inherited = Object.assign(Object.create({ salesChannel }), rest);
  assert.equal(validCustomerCheckoutReviewInput(inherited), false);
  const f = t.mock.method(globalThis, "fetch", async () => json(result));
  await assert.rejects(read(inherited), { status: 400, code: "INVALID_REQUEST" });
  await assert.rejects(read(input, undefined, ["store-a"]), { status: 400, code: "INVALID_REQUEST" });
  assert.equal(f.mock.callCount(), 0);
});

test("review binds readback to submitted scalar snapshot, not mutable caller", async t => {
  const command = { ...input };
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    assert.deepEqual(JSON.parse(init.body), input);
    command.salesChannel = "MARKETPLACE";
    command.expectedCartVersion = 5;
    return json(result);
  });
  assert.deepEqual(await read(command), result);
});

test("receipt schedule must contain exact own fields", () => {
  for (const schedule of [
    Object.assign(Object.create({ status: "OPEN_BY_SCHEDULE" }), { version: 3, unrelated: true }),
    Object.assign(Object.create({ version: 3 }), { status: "OPEN_BY_SCHEDULE", unrelated: true }),
    Object.assign(Object.create({ status: "UNAVAILABLE" }), { unrelated: true }),
  ]) {
    assert.throws(() => parseCustomerCheckoutReview({ ...result, storeSchedule: schedule }, "store-a", "customer-a", input),
      { status: 502, code: "OWNER_RESPONSE_INVALID" });
  }
});

test("checkout accepts an exact UTC expiry only for a paused Store", () => {
  const oldPause = { status: "PAUSED", version: 4 };
  const pause = { ...oldPause, pausedUntil: "2026-11-27T20:00:00.123456Z" };
  const parseSchedule = storeSchedule => parseCustomerCheckoutReview({ ...result, storeSchedule }, "store-a", "customer-a", input).storeSchedule;
  assert.deepEqual(parseSchedule(pause), pause);
  assert.deepEqual(parseSchedule(oldPause), oldPause);
  for (const schedule of [
    { ...pause, status: "OPEN_BY_SCHEDULE" },
    { ...pause, status: "CLOSED_BY_SCHEDULE" },
    { status: "UNAVAILABLE", pausedUntil: pause.pausedUntil },
    { ...pause, pausedUntil: "2026-02-30T20:00:00Z" },
    { ...pause, pausedUntil: "2026-11-27T20:00:00.1234567890Z" },
    { ...pause, pausedUntil: "2026-11-27T23:00:00+03:00" },
    { ...pause, pausedUntil: null },
    { ...pause, reason: "internal" },
  ]) assert.throws(() => parseSchedule(schedule), { status: 502, code: "OWNER_RESPONSE_INVALID" });
});

test("checkout rejects a receipt missing the owner's city fulfillment evidence", () => {
  const { cityFulfillmentPolicy: _policy, ...missing } = result;
  assert.throws(() => parseCustomerCheckoutReview(missing, "store-a", "customer-a", input),
    { status: 502, code: "OWNER_RESPONSE_INVALID" });
});

test("checkout keeps the city policy separate from the sales channel and overall eligibility", () => {
  const allowed = { storeRelation: "MARKETPLACE", status: "ALLOWED_BY_CITY_POLICY", version: 4 };
  for (const cityFulfillmentPolicy of [
    allowed,
    { ...allowed, status: "DENIED_BY_CITY_POLICY" },
    { storeRelation: "DIRECT", status: "UNCONFIGURED" },
  ]) {
    const evidence = { ...result, cityFulfillmentPolicy };
    assert.deepEqual(parseCustomerCheckoutReview(evidence, "store-a", "customer-a", input), evidence);
  }
  for (const cityFulfillmentPolicy of [
    { ...allowed, status: "UNCONFIGURED" }, { ...allowed, status: "OPEN" },
    { ...allowed, version: 0 }, { ...allowed, changedByActor: "private" }, null,
  ]) {
    assert.throws(() => parseCustomerCheckoutReview({ ...result, cityFulfillmentPolicy }, "store-a", "customer-a", input),
      { status: 502, code: "OWNER_RESPONSE_INVALID" });
  }
  assert.throws(() => parseCustomerCheckoutReview({ ...result, salesChannel: "MARKETPLACE",
    cityFulfillmentPolicy: { ...allowed, storeRelation: "DIRECT" } }, "store-a", "customer-a",
  { ...input, salesChannel: "MARKETPLACE" }), { status: 502, code: "OWNER_RESPONSE_INVALID" });
});

test("admission follows exact pickup and delivery recipient combinations", () => {
  const addressId = "addr-00000000000000000000000000000001";
  const other = { recipientPurpose: "OTHER", recipientName: "Recipient", recipientPhone: "+967770000001" };
  const delivery = { fulfillmentMode: "PARTNER_CAPTAIN", addressId, expectedAddressVersion: 2 };
  for (const command of [input, { ...input, ...other }, { ...input, ...delivery },
    { ...input, ...other, ...delivery, deliveryInstructions: "Door" }]) {
    assert.equal(validCustomerCheckoutReviewInput(command), true);
  }
  for (const command of [null, [], { ...input, ...other, recipientName: " " },
    { ...input, ...other, recipientPhone: "123" }, { ...input, ...other, recipientName: "\u0085Name" },
    { ...input, ...other, deliveryInstructions: "Door" }, { ...input, ...other, ...delivery, deliveryInstructions: "\uFFFD" },
    { ...input, ...delivery, addressId: "wrong" }, { ...input, ...delivery, expectedAddressVersion: 0 },
    { ...input, fulfillmentMode: "UNKNOWN" }]) assert.equal(validCustomerCheckoutReviewInput(command), false);
  assert.throws(() => parseCustomerCheckoutReview(null, "store-a", "customer-a", input), {status:502,code:"OWNER_RESPONSE_INVALID"});
  assert.throws(() => parseCustomerCheckoutReview(result, "store-a", "customer-a", {}), {status:502,code:"OWNER_RESPONSE_INVALID"});
  assert.deepEqual(parseCustomerCheckoutReview({ ...result, storeSchedule: { status: "UNAVAILABLE" } }, "store-a", "customer-a", input).storeSchedule, { status: "UNAVAILABLE" });
});

test("serviceability and fee evidence remain version-bound and non-payable", () => {
  const addressId = "addr-00000000000000000000000000000001";
  const command = { ...input, fulfillmentMode: "BTHWANI_CAPTAIN", addressId, expectedAddressVersion: 2 };
  const evidence = {storeCityId:"sanaa",addressCityId:"aden",addressVersion:2,policyVersion:7,radiusMetres:30000,distanceMetres:40000};
  const candidate = { ...result, fulfillmentMode: command.fulfillmentMode, delivery: {actorId:"customer-a",storeId:"store-a",addressId,status:"UNSERVICEABLE",evidence},
    blockers:[...result.blockers,"ADDRESS_UNSERVICEABLE"] };
  assert.deepEqual(parseCustomerCheckoutReview(candidate,"store-a","customer-a",command),candidate);
  for(const receipt of [{...candidate, delivery:{...candidate.delivery,evidence:{...evidence,addressVersion:3}}},
    {...candidate,blockers:result.blockers}]) assert.throws(()=>parseCustomerCheckoutReview(receipt,"store-a","customer-a",command),{status:502,code:"OWNER_RESPONSE_INVALID"});
  const zero = {...candidate,delivery:{...candidate.delivery,status:"SERVICEABLE",evidence:{...evidence,addressCityId:"sanaa",distanceMetres:0}},
    blockers:result.blockers,distanceFeeEstimate:{policyVersion:7,distanceMetres:0,feeYer:"0"}};
  assert.deepEqual(parseCustomerCheckoutReview(zero,"store-a","customer-a",command),zero);
  const parse = receipt => parseCustomerCheckoutReview(receipt, "store-a", "customer-a", command);
  for (const [distanceMetres, feeYer, valid] of [
    [0, "1", false], [1, "0", false], [1, "1", true], [1, "100000", true],
    [1, "100001", false], [1001, "1", false], [1001, "2", true],
    [1001, "100100001", false], [1001, "100100000", true],
  ]) {
    const receipt = { ...zero, delivery: { ...zero.delivery, evidence: { ...zero.delivery.evidence, distanceMetres } },
      distanceFeeEstimate: { policyVersion: 7, distanceMetres, feeYer } };
    if (valid) assert.deepEqual(parse(receipt), receipt);
    else assert.throws(() => parse(receipt), { status: 502, code: "OWNER_RESPONSE_INVALID" });
  }
  assert.throws(()=>parseCustomerCheckoutReview({...zero,distanceFeeEstimate:Object.assign(Object.create({feeYer:"0"}),{policyVersion:7,distanceMetres:0,extra:true})},"store-a","customer-a",command),{status:502,code:"OWNER_RESPONSE_INVALID"});
});


test("checkout rejects malformed actor context before transport or nested readback", async t => {
  const invalidActors = [null,123,true,["customer-a"],{},"","a "," a","a\u0000b","a\u0085b","\uD800","\u0639".repeat(65),"\u{1F600}".repeat(33),"a".repeat(129)];
  const validActors = ["customer-a","\u0639".repeat(64),"\u{1F600}".repeat(32),"\uFEFFactor","a\uFFFDb","a b","a".repeat(128)];
  const bodyFor = actorId => ({...result,actorId,merchandise:{...result.merchandise,actorId}});
  for (const actorId of validActors) assert.equal(parseCustomerCheckoutReview(bodyFor(actorId),"store-a",actorId,input).actorId,actorId);
  const fetch=t.mock.method(globalThis,"fetch",()=>assert.fail("invalid context must not dispatch"));
  for (const actorId of invalidActors) {
    assert.throws(()=>parseCustomerCheckoutReview(bodyFor(actorId),"store-a",actorId,input),{status:502,code:"OWNER_RESPONSE_INVALID"});
    await assert.rejects(reviewCurrentCustomerCheckout(origin,bearer,actorId,"store-a",input),{status:400,code:"INVALID_REQUEST"});
  }
  assert.equal(fetch.mock.callCount(),0);
});

test("checkout admits only own enumerable data fields without invoking accessors", async t => {
  let reads=0;
  const accessor=(value,key)=>Object.defineProperty({...value},key,{enumerable:true,get(){reads++;return value[key]}});
  const hidden=value=>Object.defineProperty({...value},"hidden",{value:true});
  const symbol=value=>({...value,[Symbol("extra")]:true});
  const invalid={status:502,code:"OWNER_RESPONSE_INVALID"};
  const fetch=t.mock.method(globalThis,"fetch",()=>assert.fail("invalid input must not dispatch"));
  for(const command of [accessor(input,"expectedCartVersion"),hidden(input),symbol(input)]) {
    assert.equal(validCustomerCheckoutReviewInput(command),false);
    await assert.rejects(read(command),{status:400,code:"INVALID_REQUEST"});
  }
  for(const value of [accessor(result,"cartVersion"),hidden(result),symbol(result),
    {...result,storeSchedule:accessor(result.storeSchedule,"status")},
    {...result,cityFulfillmentPolicy:hidden(result.cityFulfillmentPolicy)},
    {...result,blockers:Object.assign([...result.blockers],{extra:true})},
    {...result,merchandise:{...result.merchandise,lines:[accessor(result.merchandise.lines[0],"quantity")]}}]) {
    assert.throws(()=>parseCustomerCheckoutReview(value,"store-a","customer-a",input),invalid);
  }
  assert.equal(reads,0);
  assert.equal(fetch.mock.callCount(),0);
});

test("checkout rejects oversized recipient text before scanning whitespace", () => {
  const command={...input,recipientPurpose:"OTHER",recipientName:"a"+" ".repeat(100000)+"b",recipientPhone:"+967770000001"};
  const started=performance.now();
  assert.equal(validCustomerCheckoutReviewInput(command),false);
  assert.ok(performance.now()-started<1000,"recipient admission must be bounded before whitespace scanning");
  assert.equal(validCustomerCheckoutReviewInput({...command,recipientName:"\u{1F600}".repeat(100)}),true);
  assert.equal(validCustomerCheckoutReviewInput({...command,recipientName:"\u{1F600}".repeat(101)}),false);
});

test("current checkout pause evidence and its OpenAPI schema preserve only PostgreSQL microsecond precision", () => {
  const schema = YAML.parse(readFileSync(new URL("../contracts/openapi/dsh.openapi.yaml", import.meta.url), "utf8"));
  const rule = new RegExp(schema.components.schemas.CustomerCheckoutReview.properties.storeSchedule.properties.pausedUntil.pattern, "u");
  for (const [fraction, admitted] of [
    ["", true], [".1", true], [".000001", true], [".123456", true],
    [".123456000", true], [".000000000", true],
    [".0000001", false], [".123456001", false], [".123456789", false],
    [".1234560001", false], [".1234560000", false],
  ]) {
    const pausedUntil = "2026-11-27T20:00:00" + fraction + "Z";
    const storeSchedule = { status: "PAUSED", version: 4, pausedUntil };
    const candidate = { ...result, storeSchedule };
    if (admitted) assert.deepEqual(parseCustomerCheckoutReview(candidate, "store-a", "customer-a", input).storeSchedule, storeSchedule);
    else assert.throws(() => parseCustomerCheckoutReview(candidate, "store-a", "customer-a", input), { status: 502, code: "OWNER_RESPONSE_INVALID" });
    assert.equal(rule.test(pausedUntil), admitted, pausedUntil);
  }
});
