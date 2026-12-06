import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { parseCommercialAgreementReview, readOperatorCommercialAgreementReview, readOwnedMerchantCommercialAgreementReview } from "./commercial-agreement.ts";
import { prepareFinanceAgreementProposal } from "./isolated-agreement-command.ts";

const proposal = {
  version: 2, operationId: "proposal-0002", storeRelation: "DIRECT", feeModel: "SUBSCRIPTION",
  collector: "STORE_MANAGED", currency: "YER", commissionBasisPoints: null,
  subscriptionAmountYer: "9007199254740993", subscriptionPeriodDays: 30,
  fulfillmentModes: ["CUSTOMER_PICKUP"], proposedEffectiveAt: "2027-01-01T00:00:00Z",
  reviewState: "REVIEW_APPROVED_PENDING_ACTIVATION",
};
test("review preserves exact terms and explicit absent proposal", () => {
  assert.deepEqual(parseCommercialAgreementReview({storeId:"store-a",proposal},"store-a"), {storeId:"store-a",proposal});
  assert.deepEqual(parseCommercialAgreementReview({storeId:"store-a",proposal:null},"store-a"), {storeId:"store-a",proposal:null});
  assert.deepEqual(parseCommercialAgreementReview({storeId:"store-a",proposal:{...proposal,feeModel:"COMMISSION",commissionBasisPoints:425,subscriptionAmountYer:null,subscriptionPeriodDays:null}},"store-a").proposal.commissionBasisPoints,425);
});
test("review rejects cross-store, active status, ambiguous amount and extra evidence", () => {
  for(const raw of [
    {storeId:"other",proposal},
    {storeId:"store-a",proposal:{...proposal,reviewState:"ACTIVE"}},
    {storeId:"store-a",proposal:{...proposal,subscriptionAmountYer:9007199254740992}},
    {storeId:"store-a",proposal:{...proposal,subscriptionAmountYer:"9223372036854775808"}},
    {storeId:"store-a",proposal:{...proposal,commissionBasisPoints:1}},
    {storeId:"store-a",proposal:{...proposal,fulfillmentModes:["CUSTOMER_PICKUP","CUSTOMER_PICKUP"]}},
    {storeId:"store-a",proposal:{...proposal,proposedEffectiveAt:"2027-02-30T00:00:00Z"}},
    {storeId:"store-a",proposal:{...proposal,actorId:"private"}},
  ]) assert.throws(()=>parseCommercialAgreementReview(raw,"store-a"));
});
test("SDK binds store ID to trusted origin and rejects path injection", async () => {
  await assert.rejects(()=>readOperatorCommercialAgreementReview("http://127.0.0.1:3203","x","../wallets/me",AbortSignal.timeout(1000)));
});
test("SDK performs a bound read, rejects denied or mismatched owner responses", async () => {
  const token=Buffer.alloc(32,9).toString("base64url");
  let status=200;
  let body={storeId:"store-a",proposal};
  const owner=createServer((req,res)=>{
    assert.equal(req.url,"/v1/operators/stores/store-a/commercial-agreement");
    assert.equal(req.headers.authorization,`Bearer ${token}`);
    res.writeHead(status,{"content-type":"application/json","cache-control":"no-store"});
    res.end(JSON.stringify(body));
  });
  await new Promise((resolve,reject)=>{owner.once("error",reject);owner.listen(0,"127.0.0.1",resolve);});
  try {
    const origin=`http://127.0.0.1:${owner.address().port}`;
    const read=()=>readOperatorCommercialAgreementReview(origin,token,"store-a",AbortSignal.timeout(1000));
    assert.deepEqual(await read(),body);
    body={...body,storeId:"other"};
    await assert.rejects(read);
    status=403;
    await assert.rejects(read, {status:502});
    body={error:"FORBIDDEN"};
    await assert.rejects(read,error=>error.status===403);
  } finally { await new Promise(resolve=>owner.close(resolve)); }
});
test("malformed financial terms never become accepted review data",()=>{
  for(const value of [
    null,[],{storeId:"store-a",proposal:[]},{storeId:"store-a",proposal,unexpected:true},
    ...[
      {version:0},{version:"2"},{operationId:"x"},{storeRelation:"UNKNOWN"},
      {feeModel:"HYBRID"},{collector:"OTHER"},{currency:"USD"},
      {proposedEffectiveAt:3},{proposedEffectiveAt:"bad"},
      {fulfillmentModes:null},{fulfillmentModes:[]},{fulfillmentModes:["UNKNOWN"]},
      {fulfillmentModes:["CUSTOMER_PICKUP","PARTNER_CAPTAIN","BTHWANI_CAPTAIN","UNKNOWN"]},
      {subscriptionAmountYer:"00"},{subscriptionPeriodDays:0},
      {feeModel:"COMMISSION",commissionBasisPoints:10001,subscriptionAmountYer:null,subscriptionPeriodDays:null},
      {feeModel:"COMMISSION",commissionBasisPoints:100,subscriptionAmountYer:null,subscriptionPeriodDays:30},
    ].map(change=>({storeId:"store-a",proposal:{...proposal,...change}})),
  ]) assert.throws(()=>parseCommercialAgreementReview(value,"store-a"));
});

test("Merchant SDK reads only the merchant-owned agreement route and rejects store substitution", async () => {
  const token=Buffer.alloc(32,9).toString("base64url");
  let status=200;
  let body={storeId:"store-a",proposal};
  const owner=createServer((req,res)=>{
    assert.equal(req.url,"/v1/merchants/stores/store-a/commercial-agreement");
    assert.equal(req.method,"GET");
    assert.equal(req.headers.authorization,`Bearer ${token}`);
    res.writeHead(status,{"content-type":"application/json","cache-control":"no-store"});
    res.end(JSON.stringify(body));
  });
  await new Promise((resolve,reject)=>{owner.once("error",reject);owner.listen(0,"127.0.0.1",resolve);});
  try {
    const origin=`http://127.0.0.1:${owner.address().port}`;
    const read=()=>readOwnedMerchantCommercialAgreementReview(origin,token,"store-a",AbortSignal.timeout(1000));
    assert.deepEqual(await read(),body);
    body={storeId:"store-a",proposal:null};
    assert.deepEqual(await read(),body);
    body={storeId:"other",proposal};
    await assert.rejects(read);
    status=403;
    await assert.rejects(read, {status:502});
    body={error:"FORBIDDEN"};
    await assert.rejects(read,error=>error.status===403);
    await assert.rejects(()=>readOwnedMerchantCommercialAgreementReview(origin,token,"../wallets/me",AbortSignal.timeout(1000)),error=>error.status===400);
  } finally { await new Promise(resolve=>owner.close(resolve)); }
});

test("all eight Store-relation, fee-model and collector combinations preserve explicit reviewed terms", () => {
  for (const storeRelation of ["DIRECT", "MARKETPLACE"]) {
    for (const feeModel of ["COMMISSION", "SUBSCRIPTION"]) {
      for (const collector of ["PLATFORM_MANAGED", "STORE_MANAGED"]) {
        const terms = { ...proposal, storeRelation, feeModel, collector,
          commissionBasisPoints: feeModel === "COMMISSION" ? 375 : null,
          subscriptionAmountYer: feeModel === "SUBSCRIPTION" ? "9007199254740993" : null,
          subscriptionPeriodDays: feeModel === "SUBSCRIPTION" ? 30 : null };
        assert.deepEqual(parseCommercialAgreementReview({ storeId: "store-a", proposal: terms }, "store-a").proposal, terms);
        const { collector: explicit, ...missing } = terms;
        assert.equal(explicit, collector);
        assert.throws(() => parseCommercialAgreementReview({ storeId: "store-a", proposal: missing }, "store-a"));
      }
    }
  }
});

test("review requires exact own wire fields and a dense fulfillment list", () => {
  const { collector, ...rest } = proposal;
  const inherited = Object.assign(Object.create({ collector }), rest, { unrelated: true });
  for (const invalid of [
    { storeId: "store-a", proposal: inherited },
    { storeId: "store-a", proposal: { ...proposal, fulfillmentModes: Array(1) } },
    Object.assign(Object.create({ proposal: null }), { storeId: "store-a", unrelated: true }),
  ]) {
    assert.throws(() => parseCommercialAgreementReview(invalid, "store-a"), { status: 502 });
  }
});

test("verified financial review is detached from the untrusted input", () => {
  const original = { ...proposal, fulfillmentModes: ["CUSTOMER_PICKUP"] };
  const verified = parseCommercialAgreementReview({ storeId: "store-a", proposal: original }, "store-a");
  original.subscriptionAmountYer = "1";
  original.fulfillmentModes[0] = "UNKNOWN";
  assert.equal(verified.proposal.subscriptionAmountYer, proposal.subscriptionAmountYer);
  assert.deepEqual(verified.proposal.fulfillmentModes, ["CUSTOMER_PICKUP"]);
});

test("both agreement read routes reject non-string Store identifiers before dispatch", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({storeId:"store-a",proposal:null}, { headers: {"Cache-Control":"no-store"} }));
  for (const read of [readOperatorCommercialAgreementReview, readOwnedMerchantCommercialAgreementReview]) {
    for (const id of [["store-a"], new String("store-a"), {toString:()=>"store-a"}, undefined, 123]) {
      await assert.rejects(read("http://127.0.0.1:3203", Buffer.alloc(32,9).toString("base64url"), id, AbortSignal.timeout(1000)), { status: 400 });
    }
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("exact wire integers are admitted before numeric rounding on both agreement reads", async () => {
  const token = Buffer.alloc(32, 9).toString("base64url");
  const commission = { ...proposal, feeModel: "COMMISSION", commissionBasisPoints: 425,
    subscriptionAmountYer: null, subscriptionPeriodDays: null };
  const zeroFee = { ...commission, commissionBasisPoints: 0 };
  const wire = (terms, field, raw) => JSON.stringify({ storeId: "store-a", proposal: terms })
    .replace('"' + field + '":' + JSON.stringify(terms[field]), '"' + field + '":' + raw);
  const cases = [
    [proposal, "version", "2", true],
    [proposal, "version", "2.000", true],
    [proposal, "version", "20e-1", true],
    [proposal, "version", "2.00000000000000001", false],
    [proposal, "version", "1.99999999999999999", false],
    [proposal, "version", "9007199254740991.1", false],
    [proposal, "version", "9007199254740992", false],
    [commission, "commissionBasisPoints", "425.00000000000000001", false],
    [zeroFee, "commissionBasisPoints", "1e-9999", false],
    [zeroFee, "commissionBasisPoints", "0e-9999", true],
    [proposal, "subscriptionPeriodDays", "30.00000000000000001", false],
    [proposal, "subscriptionPeriodDays", "300e-1", true],
    [{ ...proposal, version: Number.MAX_SAFE_INTEGER }, "version", "9007199254740991", true],
  ];
  let body;
  let requests = 0;
  const owner = createServer((req, res) => {
    requests++;
    assert.equal(req.headers.authorization, "Bearer " + token);
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(body);
  });
  await new Promise((resolve, reject) => { owner.once("error", reject); owner.listen(0, "127.0.0.1", resolve); });
  try {
    const origin = "http://127.0.0.1:" + owner.address().port;
    for (const read of [readOperatorCommercialAgreementReview, readOwnedMerchantCommercialAgreementReview]) {
      for (const [terms, field, raw, accepted] of cases) {
        body = wire(terms, field, raw);
        const call = () => read(origin, token, "store-a", AbortSignal.timeout(2000));
        if (accepted) assert.deepEqual(await call(), { storeId: "store-a", proposal: terms }, raw);
        else await assert.rejects(call, { status: 502 }, raw);
      }
    }
    assert.equal(requests, cases.length * 2);
  } finally {
    owner.closeAllConnections();
    await new Promise(resolve => owner.close(resolve));
  }
});

test("both agreement reads preserve the exact PostgreSQL UTC instant domain", async () => {
  const cases = [
    ["0000-01-01T00:00:00Z", false],
    ["0001-01-01T00:00:00Z", false],
    ["0001-01-01T00:00:00.000000Z", false],
    ["0001-01-01T00:00:00.000001Z", true],
    ["2027-01-01T00:00:00.123456789Z", false],
    ["2027-01-01T00:00:00.0000001Z", false],
    ["2027-01-01T00:00:00.123456Z", true],
    ["2027-01-01T00:00:00Z", true],
    ["2028-02-29T23:59:59.000001Z", true],
    ["2027-02-29T00:00:00Z", false],
    ["2027-01-01T00:00:00+03:00", false],
    ["9999-12-31T23:59:59.999999Z", true],
    ["10000-01-01T00:00:00Z", false],
  ];
  let body;
  const token = Buffer.alloc(32, 9).toString("base64url");
  const owner = createServer((req, res) => {
    assert.equal(req.headers.authorization, "Bearer " + token);
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  });
  await new Promise((resolve, reject) => { owner.once("error", reject); owner.listen(0, "127.0.0.1", resolve); });
  try {
    const origin = "http://127.0.0.1:" + owner.address().port;
    for (const read of [readOperatorCommercialAgreementReview, readOwnedMerchantCommercialAgreementReview]) {
      for (const [stamp, valid] of cases) {
        body = { storeId: "store-a", proposal: { ...proposal, proposedEffectiveAt: stamp } };
        const parse = () => parseCommercialAgreementReview(body, "store-a");
        const call = () => read(origin, token, "store-a", AbortSignal.timeout(2000));
        if (valid) {
          assert.deepEqual(parse(), body);
          assert.deepEqual(await call(), body);
        } else {
          assert.throws(parse, { status: 502 }, stamp);
          await assert.rejects(call, { status: 502 }, stamp);
        }
      }
    }
  } finally {
    owner.closeAllConnections();
    await new Promise(resolve => owner.close(resolve));
  }
});

test("financial review rejects non-JSON own properties without evaluating accessors", () => {
  let reads = 0;
  const accessor = { ...proposal, get version() { reads++; return 2; } };
  const hidden = Object.defineProperty({ ...proposal }, "hidden", { value: true });
  const symbolic = { ...proposal, [Symbol("hidden")]: true };
  for (const terms of [accessor, hidden, symbolic]) {
    assert.throws(() => parseCommercialAgreementReview({ storeId: "store-a", proposal: terms }, "store-a"), { status: 502 });
  }
  assert.equal(reads, 0);
  const plain = { storeId: "store-a", proposal: { ...proposal } };
  assert.deepEqual(parseCommercialAgreementReview(plain, "store-a"), plain);
});

test("agreement review admits only dense JSON data arrays without executing caller code", () => {
  let invoked = 0;
  const iterator = ["CUSTOMER_PICKUP"];
  iterator[Symbol.iterator] = function* () { invoked++; yield "PARTNER_CAPTAIN"; };
  const accessor = ["CUSTOMER_PICKUP"];
  Object.defineProperty(accessor, "0", { get() { invoked++; return "PARTNER_CAPTAIN"; } });
  const inherited = Array(1);
  Object.setPrototypeOf(inherited, Object.assign(Object.create(Array.prototype), { 0: "CUSTOMER_PICKUP" }));
  for (const fulfillmentModes of [iterator, accessor, inherited, Object.assign(["CUSTOMER_PICKUP"], { extra: true })]) {
    assert.throws(() => parseCommercialAgreementReview({ storeId: "store-a", proposal: { ...proposal, fulfillmentModes } }, "store-a"), { status: 502 });
  }
  assert.equal(invoked, 0);
});

test("read and proposal share exact financial terms while preserving their distinct wire profiles", () => {
  const { version, storeRelation, currency, reviewState, ...terms } = proposal;
  const command = { ...terms, expectedVersion: version - 1, reason: "synthetic review" };
  const assertAccepted = (changes, readChanges = changes) => {
    const review = { ...proposal, ...readChanges };
    const prepared = prepareFinanceAgreementProposal({ ...command, ...changes });
    assert.deepEqual(parseCommercialAgreementReview({ storeId: "store-a", proposal: review }, "store-a").proposal, review);
    assert.equal(prepared.proposedEffectiveAt, (changes.proposedEffectiveAt ?? command.proposedEffectiveAt));
    assert.ok(Object.isFrozen(prepared.fulfillmentModes));
  };
  for (const collector of ["PLATFORM_MANAGED", "STORE_MANAGED"]) {
    for (const fulfillmentModes of [["CUSTOMER_PICKUP"], ["PARTNER_CAPTAIN", "BTHWANI_CAPTAIN", "CUSTOMER_PICKUP"]]) {
      assertAccepted({ collector, fulfillmentModes, subscriptionAmountYer: "9223372036854775807", subscriptionPeriodDays: 2147483647 });
      assertAccepted({ collector, fulfillmentModes, feeModel: "COMMISSION", commissionBasisPoints: 0, subscriptionAmountYer: null, subscriptionPeriodDays: null });
      assertAccepted({ collector, fulfillmentModes, feeModel: "COMMISSION", commissionBasisPoints: 10000, subscriptionAmountYer: null, subscriptionPeriodDays: null });
    }
  }
  for (const change of [
    { collector: "OTHER" }, { feeModel: "HYBRID" }, { commissionBasisPoints: 0 },
    { subscriptionAmountYer: "9223372036854775808" }, { subscriptionAmountYer: "0" },
    { subscriptionPeriodDays: 2147483648 }, { subscriptionPeriodDays: 0 },
    { fulfillmentModes: [] }, { fulfillmentModes: ["CUSTOMER_PICKUP", "CUSTOMER_PICKUP"] },
    { proposedEffectiveAt: "0001-01-01T00:00:00Z" },
    { proposedEffectiveAt: "2027-02-30T00:00:00Z" },
    { proposedEffectiveAt: "2027-01-01T00:00:00.0000001Z" },
  ]) {
    assert.throws(() => prepareFinanceAgreementProposal({ ...command, ...change }), { outcome: "NOT_SENT", status: 400 });
    assert.throws(() => parseCommercialAgreementReview({ storeId: "store-a", proposal: { ...proposal, ...change } }, "store-a"), { status: 502 });
  }
  assertAccepted({ proposedEffectiveAt: "2027-01-01T03:00:00.000001000+03:00" }, { proposedEffectiveAt: "2027-01-01T00:00:00.000001Z" });
  for (const proposedEffectiveAt of ["2027-01-01T03:00:00+03:00", "2027-01-01T00:00:00.000001000Z"]) {
    assert.equal(prepareFinanceAgreementProposal({ ...command, proposedEffectiveAt }).proposedEffectiveAt, proposedEffectiveAt);
    assert.throws(() => parseCommercialAgreementReview({ storeId: "store-a", proposal: { ...proposal, proposedEffectiveAt } }, "store-a"), { status: 502 });
  }
  const { commissionBasisPoints, ...withoutInactive } = command;
  assert.equal(commissionBasisPoints, null);
  assert.equal(prepareFinanceAgreementProposal(withoutInactive).subscriptionAmountYer, command.subscriptionAmountYer);
  assert.throws(() => parseCommercialAgreementReview({ storeId: "store-a", proposal: { ...proposal, commissionBasisPoints: undefined } }, "store-a"), { status: 502 });
});
