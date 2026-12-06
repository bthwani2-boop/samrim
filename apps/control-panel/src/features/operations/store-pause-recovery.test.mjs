import assert from "node:assert/strict";
import { test } from "node:test";
import { DshPublicError } from "@bthwani/dsh";
import { IdentityClientError } from "@bthwani/identity";
import { storeCommandRefusal } from "../command-recovery/store-command-refusal.ts";
import { storePauseRecovery } from "./store-pause-recovery.ts";

test("store pause persistence is isolated by actor and store", () => {
  const map = new Map();
  const storage = {getItem: k => map.get(k) ?? null, setItem: (k,v) => map.set(k,v), removeItem: k => map.delete(k)};
  const original = {operationId: "pause-123", expectedVersion: 1, weekly: [], preparationMinutes: 15, pausedUntil: null, reason: "reviewed"};
  const recovery = storePauseRecovery("operator-a", "store-a");
  recovery.retain(storage, original);
  assert.equal(storePauseRecovery("operator-b", "store-a").read(storage), null);
  assert.equal(storePauseRecovery("operator-a", "store-b").read(storage), null);
  assert.throws(() => storePauseRecovery("", "store-a"));
  assert.throws(() => storePauseRecovery("operator-a", "../store-a"));
  assert.deepEqual(storePauseRecovery("operator-a", "store-a").read(storage), original);
  assert.throws(() => recovery.clear(storage, {...original, operationId: "different-123"}));
  assert.deepEqual(recovery.read(storage), original);
  recovery.clear(storage, original);
  assert.equal(recovery.read(storage), null);
});

test("only exact owner refusals settle a fresh store availability command", () => {
  for (const [status, code, outcome] of [
    [400,"INVALID_OPERATIONAL_CHANGE","rejected"], [401,"UNAUTHENTICATED","denied"],
    [403,"STORE_OPERATION_FORBIDDEN","denied"], [404,"STORE_NOT_FOUND","conflict"],
    [409,"STORE_AVAILABILITY_VERSION_CONFLICT","conflict"], [409,"OPERATIONAL_POLICY_VERSION_CONFLICT","conflict"],
    [409,"IDEMPOTENCY_KEY_REUSED","unknown"], [400,"OWNER_RESPONSE_INVALID","unknown"],
    [409,"UNKNOWN","unknown"], [503,"OPERATION_RESULT_UNKNOWN","unknown"],
  ]) assert.equal(storeCommandRefusal(new DshPublicError(status, code)), outcome);
  assert.equal(storeCommandRefusal(new IdentityClientError(401,"UNAUTHENTICATED")), "denied");
  assert.equal(storeCommandRefusal(new Error("network lost")), "unknown");
});
