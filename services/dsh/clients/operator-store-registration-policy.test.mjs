import assert from "node:assert/strict";
import { test } from "node:test";
import { changeOperatorStoreRegistrationPolicy, getOperatorStoreRegistrationPolicy,
  isOperatorStoreRegistrationPolicy, prepareOperatorStoreRegistrationChange, validOperatorStoreRegistrationChange,
} from "./operator-store-registration-policy.ts";

const origin = "http://127.0.0.1:33222";
const bearer = Buffer.alloc(32, 8).toString("base64url");
const city = "sanaa";
const relation = "MARKETPLACE";
const path = "/v1/operators/cities/sanaa/store-registration-policy/MARKETPLACE";
const change = {
  operationId: "admission-policy-001", expectedVersion: 0, enabled: true,
  termsVersion: "merchant-terms-v1",
  termsText: "Isolated Merchant consent, no financial authorization.",
  reason: "Reviewed Operator policy decision",
};
const empty = { cityId: city, relation, version: 0, enabled: false };
const policy = {
  cityId: city, relation, version: 1, enabled: true,
  termsVersion: change.termsVersion, termsText: change.termsText,
  changedByActor: "operator-one", changeReason: change.reason,
  updatedAt: "2026-11-22T00:00:00Z",
};
const owner = (body, status = 200) => Response.json(body, {
  status, headers: { "Cache-Control": "no-store" },
});

test("Store registration policy is an exact DSH snapshot, including explicit disabled default", () => {
  assert.equal(isOperatorStoreRegistrationPolicy(empty, city, relation), true);
  assert.equal(isOperatorStoreRegistrationPolicy(policy, city, relation), true);
  assert.equal(isOperatorStoreRegistrationPolicy({ ...policy, changeReason: "" }, city, relation), false);
  for (const invalid of [
    { ...empty, enabled: true },
    { ...empty, changedByActor: "operator" },
    { ...policy, enabled: "true" },
    { ...policy, relation: "DIRECT" },
    { ...policy, updatedAt: "tomorrow" },
    { ...policy, termsText: "" },
    { ...policy, unexpected: "grants" },
    { ...policy, changedByActor: "" },
  ]) assert.equal(isOperatorStoreRegistrationPolicy(invalid, city, relation), false);
});
test("Operator policy changes refuse unverifiable terms, stale versions and extra grants", () => {
  assert.equal(validOperatorStoreRegistrationChange(change), true);
  for (const invalid of [
    { ...change, operationId: "short" },
    { ...change, expectedVersion: -1 },
    { ...change, enabled: "true" },
    { ...change, termsVersion: "../other" },
    { ...change, termsText: "" },
    { ...change, reason: "\u0001" },
    { ...change, extra: "OWNER_ADMIN" },
  ]) assert.equal(validOperatorStoreRegistrationChange(invalid), false);
});
test("Operator policy GET sends current bearer only to the DSH-owned scoped URL", async t => {
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url.toString(), origin + path);
    assert.equal(init.method, "GET");
    assert.equal(init.headers.Authorization, "Bearer " + bearer);
    assert.equal(init.credentials, "omit");
    assert.equal(init.redirect, "error");
    assert.equal(init.body, undefined);
    return owner(empty);
  });
  assert.deepEqual(await getOperatorStoreRegistrationPolicy(origin, city, relation, bearer), empty);
});
test("Operator policy PATCH verifies DSH's versioned committed response", async t => {
  const calls = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url.toString(), origin + path);
    assert.equal(init.method, "PATCH");
    assert.equal(init.headers.Authorization, "Bearer " + bearer);
    assert.equal(init.credentials, "omit");
    assert.equal(init.redirect, "error");
    assert.deepEqual(JSON.parse(init.body), change);
    return owner({ policy, replay: false });
  });
  assert.deepEqual(await changeOperatorStoreRegistrationPolicy(origin, city, relation, bearer, change),
    { policy, replay: false });
  assert.equal(calls.mock.callCount(), 1);
});
test("Operator policy PATCH refuses forged policy versions and invented actor privileges", async t => {
  t.mock.method(globalThis, "fetch", async () => owner({ policy: { ...policy, version: 2 }, replay: false }));
  await assert.rejects(changeOperatorStoreRegistrationPolicy(origin, city, relation, bearer, change),
    { code: "OPERATION_RESULT_UNKNOWN" });
});
test("Operator policy PATCH returns uncertainty for a lost owner response without auto-retrying", async t => {
  const calls = t.mock.method(globalThis, "fetch", async () => { throw Error("network lost after commit"); });
  await assert.rejects(changeOperatorStoreRegistrationPolicy(origin, city, relation, bearer, change),
    { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(calls.mock.callCount(), 1);
});
test("Operator policy SDK fails closed for invalid credentials, city, relation or DSH scope", async t => {
  const calls = t.mock.method(globalThis, "fetch", async () => { assert.fail("unsafe outbound fetch"); });
  await assert.rejects(getOperatorStoreRegistrationPolicy(origin, "../city", relation, bearer),
    { code: "INVALID_STORE_REGISTRATION" });
  await assert.rejects(getOperatorStoreRegistrationPolicy(origin, city, "PARTNER", bearer),
    { code: "INVALID_STORE_REGISTRATION" });
  await assert.rejects(getOperatorStoreRegistrationPolicy(origin, city, relation, "bad"),
    { code: "UNAUTHENTICATED" });
  await assert.rejects(changeOperatorStoreRegistrationPolicy(origin, city, relation, bearer,
    { ...change, extra: "scope" }), { code: "INVALID_STORE_REGISTRATION" });
  assert.equal(calls.mock.callCount(), 0);
});
test("Operator policy owner refusal propagates permission denial without creating a policy", async t => {
  t.mock.method(globalThis, "fetch", async () => owner({ code: "STORE_OPERATION_FORBIDDEN" }, 403));
  await assert.rejects(changeOperatorStoreRegistrationPolicy(origin, city, relation, bearer, change),
    { status: 403 });
});

test("retained owner policy without the omitted legacy reason remains readable", async t => {
  const { changeReason, ...retained } = policy;
  assert.equal(isOperatorStoreRegistrationPolicy(retained, city, relation), true);
  t.mock.method(globalThis, "fetch", async () => owner(retained));
  assert.deepEqual(await getOperatorStoreRegistrationPolicy(origin, city, relation, bearer), retained);
});
test("policy wire admission rejects unsafe versions, invalid Unicode, and malformed scope", async t => {
  for (const invalid of [
    { ...change, expectedVersion: Number.MAX_SAFE_INTEGER },
    { ...change, reason: "valid\u0085invalid" },
    { ...change, reason: "\u0085" },
    { ...change, termsText: "\ud800" },
    { ...change, reason: "\udfff" },
  ]) assert.equal(validOperatorStoreRegistrationChange(invalid), false);
  for (const invalid of [
    { ...policy, changedByActor: " operator" },
    { ...policy, changedByActor: "é".repeat(65) },
    { ...policy, changedByActor: "operator\u0085a" },
    { ...policy, termsText: "invalid\u0000terms" },
    { ...policy, changeReason: "invalid\u0085reason" },
  ]) assert.equal(isOperatorStoreRegistrationPolicy(invalid, city, relation), false);
  const calls = t.mock.method(globalThis, "fetch", async () => assert.fail("no unsafe fetch"));
  await assert.rejects(getOperatorStoreRegistrationPolicy(origin, ["sanaa"], relation, bearer), { code: "INVALID_STORE_REGISTRATION" });
  await assert.rejects(getOperatorStoreRegistrationPolicy(origin, city, relation, [bearer]), { code: "UNAUTHENTICATED" });
  assert.equal(calls.mock.callCount(), 0);
});
test("owner-normalized committed policy accepts Go Unicode whitespace and preserves BOM", async t => {
  const requested = { ...change, termsText: "\u0085\uFEFFterms\u0085", reason: "\u0085Reviewed\u0085" };
  const committed = { ...policy, termsText: "\uFEFFterms", changeReason: "Reviewed" };
  assert.equal(validOperatorStoreRegistrationChange(requested), true);
  const calls = t.mock.method(globalThis, "fetch", async (_url, init) => {
    assert.deepEqual(JSON.parse(init.body), requested);
    return owner({ policy: committed, replay: true });
  });
  assert.deepEqual(await changeOperatorStoreRegistrationPolicy(origin, city, relation, bearer, requested),
    { policy: committed, replay: true });
  assert.equal(calls.mock.callCount(), 1);
});

test("GET fails closed on a forged snapshot; a retained read cannot confirm a write", async t => {
  const { changeReason, ...retained } = policy;
  let reply = owner({ ...policy, cityId: "other" });
  t.mock.method(globalThis, "fetch", async () => reply);
  await assert.rejects(getOperatorStoreRegistrationPolicy(origin, city, relation, bearer),
    { code: "OWNER_RESPONSE_INVALID" });
  reply = owner({ policy: retained, replay: true });
  await assert.rejects(changeOperatorStoreRegistrationPolicy(origin, city, relation, bearer, change),
    { code: "OPERATION_RESULT_UNKNOWN" });
});

// The caller may change while the asynchronous owner call is in flight.
test("immutable wire command cannot be confirmed by a substituted receipt", async t => {
  const input = { ...change };
  let requested;
  const calls = t.mock.method(globalThis, "fetch", async (_url, init) => {
    requested = JSON.parse(init.body);
    input.reason = "Different reason";
    return owner({ policy: { ...policy, changeReason: input.reason }, replay: false });
  });
  await assert.rejects(changeOperatorStoreRegistrationPolicy(origin, city, relation, bearer, input),
    { code: "OPERATION_RESULT_UNKNOWN" });
  assert.deepEqual(requested, change);
  assert.equal(calls.mock.callCount(), 1);
  input.reason = change.reason;
  calls.mock.mockImplementation(async (_url, init) => {
    assert.deepEqual(JSON.parse(init.body), change);
    input.reason = "Different reason";
    return owner({ policy, replay: true });
  });
  assert.deepEqual(await changeOperatorStoreRegistrationPolicy(origin, city, relation, bearer, input), { policy, replay: true });
});
test("policy commands require exact own data fields without evaluating getters or serializers", async t => {
  let evaluated = 0;
  const getter = { ...change };
  Object.defineProperty(getter, "reason", { enumerable: true, get() { evaluated++; return change.reason; } });
  const hidden = { ...change };
  Object.defineProperty(hidden, "extra", { value: 1 });
  const symbol = { ...change, [Symbol("extra")]: 1 };
  const custom = { ...change, toJSON() { evaluated++; return change; } };
  const calls = t.mock.method(globalThis, "fetch", async () => assert.fail("invalid command dispatched"));
  for (const value of [Object.create(change), Object.assign(Object.create({ toJSON() { evaluated++; return change; } }), change), getter, hidden, symbol, custom]) {
    assert.equal(validOperatorStoreRegistrationChange(value), false);
    await assert.rejects(changeOperatorStoreRegistrationPolicy(origin, city, relation, bearer, value),
      { code: "INVALID_STORE_REGISTRATION" });
  }
  assert.equal(evaluated, 0);
  assert.equal(calls.mock.callCount(), 0);
  const prepared = prepareOperatorStoreRegistrationChange(change);
  assert.deepEqual(prepared, change);
  assert.equal(Object.isFrozen(prepared), true);
});
test("policy snapshots reject inherited or accessor-backed audit evidence", () => {
  let evaluated = 0;
  const getter = { ...policy };
  Object.defineProperty(getter, "updatedAt", { enumerable: true, get() { evaluated++; return policy.updatedAt; } });
  assert.equal(isOperatorStoreRegistrationPolicy(Object.create(empty), city, relation), false);
  assert.equal(isOperatorStoreRegistrationPolicy(Object.create(policy), city, relation), false);
  assert.equal(isOperatorStoreRegistrationPolicy(getter, city, relation), false);
  assert.equal(evaluated, 0);
});

test("registration revision reserves the final exact successor for closure", () => {
  const max = Number.MAX_SAFE_INTEGER;
  assert.equal(validOperatorStoreRegistrationChange({ ...change, expectedVersion: max - 2 }), true);
  assert.equal(validOperatorStoreRegistrationChange({ ...change, expectedVersion: max - 1 }), false);
  assert.equal(validOperatorStoreRegistrationChange({ ...change, expectedVersion: max - 1, enabled: false }), true);
  assert.equal(validOperatorStoreRegistrationChange({ ...change, expectedVersion: max, enabled: false }), false);
  assert.equal(isOperatorStoreRegistrationPolicy({ ...policy, version: max - 1 }, city, relation), true);
  assert.equal(isOperatorStoreRegistrationPolicy({ ...policy, version: max }, city, relation), false);
  assert.equal(isOperatorStoreRegistrationPolicy({ ...policy, version: max, enabled: false }, city, relation), true);
});

test("registration history cannot admit accessor or inherited owner evidence", async () => {
  const { isStoreRegistrationPolicyHistoryPage } = await import("./operator-store-registration-policy-history.ts");
  let evaluated=0;
  const row={version:2,enabled:true,termsVersion:"v01",changedByActor:"operator-a",changeReason:"Reviewed",updatedAt:"2026-11-23T00:00:00Z"};
  const document={cityId:"sanaa",relation:"DIRECT",entries:[row]};
  assert.equal(isStoreRegistrationPolicyHistoryPage(document,"sanaa","DIRECT"),true);
  const getter=Object.defineProperty({...row},"version",{enumerable:true,get(){evaluated++;return 2;}});
  for(const entries of [[getter],new Array(1),Object.assign([row],{extra:1}),[Object.assign(Object.create({}),row)]]) {
    assert.equal(isStoreRegistrationPolicyHistoryPage({...document,entries},"sanaa","DIRECT"),false);
  }
  assert.equal(evaluated,0);
});

test("registration evidence is consistent across Merchant choices, Operator commands and immutable history", async () => {
  const { parseMerchantRegistrationOptions, validMerchantStoreRegistration } = await import("./merchant-registration.ts");
  const { isStoreRegistrationPolicyHistoryPage } = await import("./operator-store-registration-policy-history.ts");
  const choice = { cityId: city, relation, policyVersion: 1, termsVersion: change.termsVersion, termsText: change.termsText };
  const registration = { operationId: "register-store-001", name: "Fixture", cityId: city, verticalId: "grocery",
    relation, latitude: 15, longitude: 44, policyVersion: 1, termsVersion: choice.termsVersion, acceptedTerms: true };
  const { cityId, relation: storedRelation, termsText, ...history } = policy;
  const options = candidate => ({ choices: [candidate], verticals: ["grocery"] });
  const historyAdmitted = row => isStoreRegistrationPolicyHistoryPage({ cityId, relation: storedRelation, entries: [row] }, cityId, storedRelation);
  for (const [termsVersion, admitted] of [["abc",true],["a".repeat(80),true],["ab",false],["a".repeat(81),false],["abc\n",false],["ABC",false],["abc\u0000",false],["abc\u2028",false]]) {
    assert.equal(validOperatorStoreRegistrationChange({...change,termsVersion}), admitted, "command version "+JSON.stringify(termsVersion));
    assert.equal(isOperatorStoreRegistrationPolicy({...policy,termsVersion},city,relation),admitted);
    assert.equal(validMerchantStoreRegistration({...registration,termsVersion}),admitted);
    assert.equal(historyAdmitted({...history,termsVersion}),admitted);
    if(admitted) assert.deepEqual(parseMerchantRegistrationOptions(options({...choice,termsVersion})),options({...choice,termsVersion}));
    else assert.throws(()=>parseMerchantRegistrationOptions(options({...choice,termsVersion})),{code:"OWNER_RESPONSE_INVALID"});
  }
  for (const [termsText, admitted] of [["\u{1f600}".repeat(4000),true],["\u0085",false],["a\u0000b",false],["\ud800",false],["x".repeat(4001),false],[" "+ "x".repeat(4000),false]]) {
    assert.equal(validOperatorStoreRegistrationChange({...change,termsText}),admitted);
    assert.equal(isOperatorStoreRegistrationPolicy({...policy,termsText},city,relation),admitted);
    if(admitted) assert.deepEqual(parseMerchantRegistrationOptions(options({...choice,termsText})),options({...choice,termsText}));
    else assert.throws(()=>parseMerchantRegistrationOptions(options({...choice,termsText})),{code:"OWNER_RESPONSE_INVALID"});
  }
  for (const [version,enabled,admitted] of [[1,true,true],[Number.MAX_SAFE_INTEGER,false,true],[Number.MAX_SAFE_INTEGER,true,false],[0,true,false]]) {
    assert.equal(isOperatorStoreRegistrationPolicy({...policy,version,enabled},city,relation),admitted);
    assert.equal(historyAdmitted({...history,version,enabled}),admitted);
  }
  assert.equal(validOperatorStoreRegistrationChange({...change,reason:" \u0085Reviewed "}),true);
  assert.equal(historyAdmitted({...history,changeReason:" Reviewed "}),false);
  assert.equal(historyAdmitted({...history,changeReason:"Reviewed\u0085"}),false);
  assert.equal(historyAdmitted({...history,changeReason:"Review\u0001ed"}),false);
  for (const [updatedAt, admitted] of [
    ["0000-01-01T00:00:00Z",false],
    ["0001-01-01T00:00:00Z",false],
    ["0001-01-01T03:00:00.000000000Z",true],
    ["0001-01-01T03:00:00+03:00",false],
    ["0001-01-01T00:00:00.000000001Z",true],
    ["0001-01-01T00:00:00+03:00",false],
    ["9999-12-31T23:59:59-03:00",false],
    ["9999-12-31T23:59:59.999999999Z",true],
  ]) {
    assert.equal(isOperatorStoreRegistrationPolicy({...policy,updatedAt},city,relation),admitted,"policy timestamp "+updatedAt);
    assert.equal(historyAdmitted({...history,updatedAt}),admitted,"history timestamp "+updatedAt);
  }
});