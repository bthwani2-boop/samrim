import assert from "node:assert/strict";
import { test } from "node:test";
import { DshPublicError } from "@bthwani/dsh";
import { IdentityClientError } from "@bthwani/identity";
import { dshCommandRefusal } from "./dsh-command-refusal.ts";

test("store and policy refusals admit only exact owner outcomes", () => {
  const signal = new AbortController().signal;
  for (const [status, code, expected] of [
    [400, "INVALID_OPERATIONAL_CHANGE", "rejected"],
    [400, "INVALID_STORE_REGISTRATION", "rejected"],
    [401, "UNAUTHENTICATED", "denied"],
    [403, "STORE_OPERATION_FORBIDDEN", "denied"],
    [404, "STORE_NOT_FOUND", "conflict"],
    [409, "STORE_AVAILABILITY_VERSION_CONFLICT", "conflict"],
    [409, "OPERATIONAL_POLICY_VERSION_CONFLICT", "conflict"],
    [409, "STORE_REGISTRATION_POLICY_CHANGED", "conflict"],
    [409, "IDEMPOTENCY_KEY_REUSED", "unknown"],
    [409, "OTHER", "unknown"],
    [409, "UNKNOWN", "unknown"],
    [400, "OTHER", "unknown"],
    [400, "OWNER_RESPONSE_INVALID", "unknown"],
    [503, "OPERATION_RESULT_UNKNOWN", "unknown"],
  ]) {
    const error = new DshPublicError(status, code);
    assert.equal(dshCommandRefusal("store-policy", error).status, expected);
    assert.equal(dshCommandRefusal("store-policy", error, signal).status, expected);
  }
  assert.equal(dshCommandRefusal("store-policy", new IdentityClientError(409, "SESSION_CONTEXT_CHANGED"), signal).status, "unknown");
  assert.equal(dshCommandRefusal("store-policy", new IdentityClientError(401, "UNAUTHORIZED"), signal).status, "denied");
  assert.equal(dshCommandRefusal("store-policy", new IdentityClientError(401, "UNAUTHENTICATED")).status, "unknown");
  assert.equal(dshCommandRefusal("store-policy", new Error("network lost")).status, "unknown");
  assert.equal(dshCommandRefusal("store-policy", { status: 409 }, signal).status, "unknown");
  const cancelled = new AbortController();
  cancelled.abort();
  assert.equal(dshCommandRefusal("store-policy", new DshPublicError(409, "OPERATIONAL_POLICY_VERSION_CONFLICT"), cancelled.signal).status, "unknown");
});

test("operator command families never interpret a foreign owner or resource refusal as a terminal result", () => {
  const scopes = ["store-policy", "catalog-category", "catalog-vertical", "captain-standing"];
  const cases = [
    [409, "OPERATIONAL_POLICY_VERSION_CONFLICT", ["conflict","unknown","unknown","unknown"]],
    [409, "CATALOG_CATEGORY_CONFLICT", ["unknown","conflict","unknown","unknown"]],
    [409, "CATALOG_VERTICAL_CONFLICT", ["unknown","unknown","conflict","unknown"]],
    [409, "CAPTAIN_STANDING_VERSION_CONFLICT", ["unknown","unknown","unknown","conflict"]],
    [404, "STORE_NOT_FOUND", ["conflict","rejected","unknown","unknown"]],
    [400, "INVALID_REQUEST", ["unknown","rejected","rejected","rejected"]],
    [400, "INVALID_STORE_REGISTRATION", ["rejected","unknown","unknown","unknown"]],
    [409, "IDEMPOTENCY_KEY_REUSED", ["unknown","unknown","unknown","unknown"]],
  ];
  for (const [status, code, outcomes] of cases) {
    for (const [index, scope] of scopes.entries()) {
      assert.equal(dshCommandRefusal(scope, new DshPublicError(status, code)).status, outcomes[index]);
      assert.equal(dshCommandRefusal(scope, new IdentityClientError(status, code)).status, "unknown");
    }
  }
  const cancelled = AbortSignal.abort();
  for (const scope of scopes) {
    assert.deepEqual(dshCommandRefusal(scope, new IdentityClientError(401, "UNAUTHORIZED")), {status:"denied",httpStatus:401});
    assert.deepEqual(dshCommandRefusal(scope, new IdentityClientError(403, "FORBIDDEN")), {status:"denied",httpStatus:403});
    assert.deepEqual(dshCommandRefusal(scope, new IdentityClientError(403, "STORE_OPERATION_FORBIDDEN")), {status:"unknown"});
    assert.deepEqual(dshCommandRefusal(scope, new DshPublicError(403, "FORBIDDEN"), cancelled), {status:"unknown"});
  }
});
