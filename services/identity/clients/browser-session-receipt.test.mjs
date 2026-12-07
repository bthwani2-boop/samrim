import assert from "node:assert/strict";
import { test } from "node:test";
import { identitySessionClock, operatorOperationScopesPresent, parseBrowserIdentitySession, parseVerifiedIdentitySession } from "./index.ts";
import { captureIdentityFamilyContext } from "./persistent-sessions.ts";

test("policy presentation requires every generated scope without disabling independent read and preview", () => {
  const reads = ["getCityStoreOperationalPolicy", "getCityDeliveryPolicy", "getCityFulfillmentPolicy",
    "getOperatorStoreRegistrationPolicy", "listCityStoreOperationalPolicyHistory",
    "listOperatorStoreRegistrationPolicyHistory", "previewCityDeliveryPolicy"];
  const operationalWrites = ["replaceCityStoreOperationalPolicy", "replaceCityDeliveryPolicy", "replaceCityFulfillmentPolicy"];
  const registration = "changeOperatorStoreRegistrationPolicy";
  for (const grants of [[], ["platform_policies"], ["operations"], ["merchant"],
    ["platform_policies", "operations"], ["platform_policies", "merchant"],
    ["platform_policies", "operations", "merchant"], ["platform_policies", "finance"]]) {
    const access = { session: { role: "operator" }, grants, originalOperator: false };
    for (const operation of reads) assert.equal(operatorOperationScopesPresent(access, operation), grants.includes("platform_policies"), operation);
    for (const operation of operationalWrites) assert.equal(operatorOperationScopesPresent(access, operation), grants.includes("platform_policies") && grants.includes("operations"), operation);
    assert.equal(operatorOperationScopesPresent(access, registration), grants.includes("platform_policies") && grants.includes("merchant"));
    assert.equal(operatorOperationScopesPresent({ ...access, originalOperator: true }, registration), grants.includes("platform_policies") && grants.includes("merchant"));
    assert.equal(operatorOperationScopesPresent({ ...access, session: { role: "merchant" } }, registration), false);
    assert.equal(operatorOperationScopesPresent(access, "unknownOperation"), false);
  }
});

test("browser session receipt and family constraint admit one exact detached Identity representation", () => {
  const familyId = "11111111-1111-4111-a111-111111111111";
  const receipt = { actorId: "merchant-a", role: "merchant", familyId, sessionExpiresAt: new Date(Date.now() + 60_000).toISOString() };
  const parsed = parseBrowserIdentitySession(receipt);
  assert.deepEqual(parsed, receipt);
  assert.ok(Object.isFrozen(parsed));
  receipt.actorId = "successor";
  assert.equal(parsed.actorId, "merchant-a");
  for (const invalid of [familyId + "\n", familyId + "\r", familyId.toUpperCase(), "", null, 42]) {
    const value = { ...parsed, familyId: invalid };
    assert.throws(() => parseBrowserIdentitySession(value), { code: "OWNER_RESPONSE_INVALID" });
    assert.throws(() => captureIdentityFamilyContext(value, "merchant"), { code: "INVALID_REQUEST" });
    assert.throws(() => captureIdentityFamilyContext(value), { code: "INVALID_REQUEST" });
  }
  assert.throws(() => parseBrowserIdentitySession({ ...parsed, familyId: undefined }), { code: "OWNER_RESPONSE_INVALID" });
  assert.throws(() => captureIdentityFamilyContext({ ...parsed, familyId: undefined }, "merchant"), { code: "INVALID_REQUEST" });
  let invoked = 0;
  const accessor = { ...parsed, get familyId() { invoked++; return familyId; } };
  for (const value of [accessor, Object.create(parsed), { ...parsed, unexpected: true },
    { ...parsed, role: "invalid" }, { ...parsed, actorId: " " },
    { ...parsed, sessionExpiresAt: "2026-02-30T00:00:00Z" }]) {
    assert.throws(() => parseBrowserIdentitySession(value), { code: "OWNER_RESPONSE_INVALID" });
  }
  assert.equal(invoked, 0);
});

test("Identity parsers retain the original observation across detached copies and reject expired receipts after rollback", t => {
  const epoch = 1796000000000;
  let wall = epoch, mono = 100;
  t.mock.method(Date, "now", () => wall);
  t.mock.method(performance, "now", () => mono);
  const principal = { actorId: "merchant-a", role: "merchant", sessionExpiresAt: new Date(epoch + 500).toISOString() };
  for (const [parse, raw] of [
    [parseVerifiedIdentitySession, { ...principal }],
    [parseBrowserIdentitySession, { ...principal, familyId: "11111111-1111-4111-a111-111111111111" }],
  ]) {
    wall = epoch;
    mono += 100;
    const first = parse(raw);
    const second = parse(first);
    assert.equal(identitySessionClock(first), identitySessionClock(second));
    wall = epoch + 1000;
    assert.throws(() => parse(first), { code: "OWNER_RESPONSE_INVALID" });
    wall = epoch;
    for (const prior of [raw, first, second]) {
      assert.throws(() => parse(prior), { code: "OWNER_RESPONSE_INVALID" });
    }
  }
});
