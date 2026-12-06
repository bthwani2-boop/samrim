import assert from "node:assert/strict";
import { test } from "node:test";
import { DshPublicError } from "@bthwani/dsh";
import { IdentityClientError } from "@bthwani/identity";
import { storeCommandRefusal } from "./store-command-refusal.ts";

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
    assert.equal(storeCommandRefusal(error), expected);
    assert.equal(storeCommandRefusal(error, signal), expected);
  }
  assert.equal(storeCommandRefusal(new IdentityClientError(409, "SESSION_CONTEXT_CHANGED"), signal), "unknown");
  assert.equal(storeCommandRefusal(new IdentityClientError(401, "UNAUTHORIZED"), signal), "denied");
  assert.equal(storeCommandRefusal(new IdentityClientError(401, "UNAUTHENTICATED")), "denied");
  assert.equal(storeCommandRefusal(new Error("network lost")), "unknown");
  assert.equal(storeCommandRefusal({ status: 409 }, signal), "unknown");
  const cancelled = new AbortController();
  cancelled.abort();
  assert.equal(storeCommandRefusal(new DshPublicError(409, "OPERATIONAL_POLICY_VERSION_CONFLICT"), cancelled.signal), "unknown");
});
