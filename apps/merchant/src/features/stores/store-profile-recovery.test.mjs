import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { DshPublicError } from "@bthwani/dsh";
import { withMutationRecoveryLock } from "../mutation-recovery/recovery-lock.ts";
import { claimProfileChange, openProfileRecovery, profileRejection, settleProfileChange } from "./store-profile-recovery.ts";

test("classify terminal stale-version and nonterminal publication decisions without trusting generic denial", () => {
  assert.equal(profileRejection(new DshPublicError(409, "STORE_PROFILE_VERSION_CONFLICT")), "version");
  assert.equal(profileRejection(new DshPublicError(403, "STORE_PROFILE_PUBLISHED")), "published");
  for (const error of [
    new DshPublicError(403, "STORE_OPERATION_FORBIDDEN"),
    new DshPublicError(401, "UNAUTHENTICATED"),
    new DshPublicError(409, "IDEMPOTENCY_KEY_REUSED"),
    new DshPublicError(503, "OPERATION_RESULT_UNKNOWN"),
    new DshPublicError(409, "STORE_PROFILE_PUBLISHED"),
    { status: 403, code: "STORE_PROFILE_PUBLISHED" },
  ]) assert.equal(profileRejection(error), null);
});

function fixture() {
  const storage = new Map();
  const port = {
    read: async key => storage.get(key) ?? null,
    write: async (key, value) => { storage.set(key, value); },
    lock: (key, action) => withMutationRecoveryLock("android", key, action),
    digest: async value => createHash("sha256").update(value).digest("hex"),
    randomUUID,
  };
  return { storage, port };
}
const scope = { actorId: "merchant-1", storeId: "store-1" };
const draft = { name: "Private store name", description: "Private description", expectedVersion: 3 };
const signal = () => new AbortController().signal;

test("reopen retains original operation and version even when the owner has advanced", async () => {
  const { port, storage } = fixture();
  const opened = await openProfileRecovery(port, scope);
  const first = await claimProfileChange(port, opened, draft, signal());
  const reopened = await openProfileRecovery(port, scope);
  const retry = await claimProfileChange(port, reopened, { ...draft, expectedVersion: 4 }, signal());
  assert.deepEqual(retry.command, first.command);
  assert.equal(retry.command.expectedVersion, 3);
  assert.doesNotMatch([...storage.values()].join(""), /Private|merchant-1|store-1/);
  await assert.rejects(claimProfileChange(port, reopened, { ...draft, name: "different" }, signal()), /PROFILE_RECOVERY_MISMATCH/);
  await settleProfileChange(port, retry.recovery);
  const next = await claimProfileChange(port, await openProfileRecovery(port, scope), { ...draft, expectedVersion: 4 }, signal());
  assert.notEqual(next.command.operationId, first.command.operationId);
});

test("concurrent stale form cannot create a second generation or erase a successor", async () => {
  const { port } = fixture();
  const a = await openProfileRecovery(port, scope);
  const b = await openProfileRecovery(port, scope);
  const results = await Promise.allSettled([claimProfileChange(port, a, draft, signal()), claimProfileChange(port, b, draft, signal())]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  const first = results.find(r => r.status === "fulfilled").value;
  await settleProfileChange(port, first.recovery);
  const second = await claimProfileChange(port, await openProfileRecovery(port, scope), { ...draft, expectedVersion: 4 }, signal());
  await assert.rejects(settleProfileChange(port, first.recovery), /PROFILE_RECOVERY_CHANGED/);
  assert.deepEqual((await openProfileRecovery(port, scope)).record, second.recovery.record);
});

test("scope isolation and malformed recovery fail closed", async () => {
  const { port, storage } = fixture();
  const opened = await openProfileRecovery(port, scope);
  await claimProfileChange(port, opened, draft, signal());
  assert.equal((await openProfileRecovery(port, { ...scope, actorId: "merchant-2" })).record, null);
  assert.equal((await openProfileRecovery(port, { ...scope, storeId: "store-2" })).record, null);
  storage.set(opened.key, '{"expectedVersion":3,"expectedVersion":4,"attempt":{}}');
  await assert.rejects(openProfileRecovery(port, scope), /PROFILE_RECOVERY_INVALID/);
});

test("abort before lock admission never persists; abort during persistence retains identity", async () => {
  const { port, storage } = fixture();
  const opened = await openProfileRecovery(port, scope);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(claimProfileChange(port, opened, draft, controller.signal));
  assert.equal(storage.size, 0);
  const interrupted = new AbortController();
  const original = port.write;
  port.write = async (key, value) => { await original(key, value); interrupted.abort(); };
  await assert.rejects(claimProfileChange(port, opened, draft, interrupted.signal));
  assert.ok((await openProfileRecovery(port, scope)).record);
});

test("profile recovery never coerces a non-string Store identifier into a recovery key", async () => {
  const { port } = fixture();
  let coercions = 0;
  let digests = 0;
  const digest = port.digest;
  port.digest = async value => { digests++; return digest(value); };
  const object = { toString() { coercions++; return scope.storeId; } };
  for (const storeId of [object, [scope.storeId], 123, null, "store-a\n", "a".repeat(65)]) {
    await assert.rejects(openProfileRecovery(port, { ...scope, storeId }), /PROFILE_RECOVERY_INVALID/);
  }
  for (const actorId of [object, [scope.actorId], 123, null, "actor\n"]) {
    await assert.rejects(openProfileRecovery(port, { ...scope, actorId }), /PROFILE_RECOVERY_INVALID/);
  }
  assert.equal(coercions, 0);
  assert.equal(digests, 0);
  assert.equal((await openProfileRecovery(port, scope)).record, null);
});
