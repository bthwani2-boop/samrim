import assert from "node:assert/strict";
import { test } from "node:test";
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
