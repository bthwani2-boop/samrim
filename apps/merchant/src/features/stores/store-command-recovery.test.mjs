import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { DshPublicError } from "@bthwani/dsh";
import { withNativeMerchantCommand } from "../mutation-recovery/native-command-exclusion.ts";
import { claimProfileChange, executeAvailabilityChange, openAvailabilityRecovery, openProfileRecovery, profileRejection, settleProfileChange } from "./store-command-recovery.ts";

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
    lock: (key, action) => withNativeMerchantCommand("android", key, action),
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

test("both historical v1 records keep exact keys, generation and command bytes across cutover", async () => {
  const { port, storage } = fixture();
  const scopeHash = await port.digest(JSON.stringify([scope.actorId, scope.storeId]));
  const profileKey = "bthwani.merchant.store-profile-attempt.v1." + scopeHash;
  const availabilityKey = "bthwani.merchant.store-availability-attempt.v1." + scopeHash;
  const operationId = "11111111-1111-4111-8111-111111111111";
  const profileAttempt = { operationId, fingerprint: await port.digest(JSON.stringify([3, draft.name, draft.description])) };
  const profileRaw = JSON.stringify({ expectedVersion: 3, attempt: profileAttempt });
  storage.set(profileKey, profileRaw);
  const availabilityDraft = { expectedVersion: 5, weekly: [{ weekday: 0, opens: 480, closes: 1020 }],
    preparationMinutes: 15, pausedUntil: "2026-12-07T00:00:00.000Z", reason: "Original pause" };
  const availabilityAttempt = { operationId: "22222222-2222-4222-8222-222222222222",
    fingerprint: await port.digest(JSON.stringify([5, availabilityDraft.weekly, 15, availabilityDraft.pausedUntil, availabilityDraft.reason])) };
  const availabilityRaw = JSON.stringify({ expectedVersion: 5, pausedUntil: availabilityDraft.pausedUntil, attempt: availabilityAttempt });
  storage.set(availabilityKey, availabilityRaw);
  const profile = await openProfileRecovery(port, scope);
  const availability = await openAvailabilityRecovery(port, scope.actorId, scope.storeId);
  assert.equal(profile.key, profileKey);
  assert.equal(availability.key, availabilityKey);
  const result = await claimProfileChange(port, profile, { ...draft, expectedVersion: 9 }, signal());
  assert.deepEqual(result.command, { ...draft, operationId });
  assert.equal(storage.get(profileKey), profileRaw);
  await assert.rejects(executeAvailabilityChange(port, availability, { ...availabilityDraft, expectedVersion: 9, pausedUntil: null },
    signal(), async command => {
      assert.deepEqual(command, { ...availabilityDraft, operationId: availabilityAttempt.operationId });
      throw Error("Unknown outcome");
    }), /Unknown outcome/);
  assert.equal(storage.get(availabilityKey), availabilityRaw);
  await settleProfileChange(port, result.recovery);
  assert.equal(storage.get(availabilityKey), availabilityRaw);
  assert.equal((await openProfileRecovery(port, scope)).record.attempt.settled, true);
  assert.equal(await executeAvailabilityChange(port, availability, availabilityDraft, signal(), async () => {}), "saved");
  assert.equal((await openAvailabilityRecovery(port, scope.actorId, scope.storeId)).record.attempt.settled, true);
  assert.equal(storage.size, 2);
});

test("shared recovery rejects non-string digests for both operations without coercion, reading or writing storage", async () => {
  const { port } = fixture();
  let coercions = 0, reads = 0, writes = 0;
  port.read = async () => { reads++; return null; };
  port.write = async () => { writes++; };
  port.digest = async () => ({ toString() { coercions++; return "a".repeat(64); } });
  await assert.rejects(openProfileRecovery(port, scope), /PROFILE_RECOVERY_INVALID/);
  await assert.rejects(openAvailabilityRecovery(port, scope.actorId, scope.storeId), /AVAILABILITY_RECOVERY_INVALID/);
  assert.deepEqual({ coercions, reads, writes }, { coercions: 0, reads: 0, writes: 0 });
});

const availabilityDraft = { expectedVersion: 3, weekly: [{ weekday: 0, opens: 480, closes: 1020 }],
  preparationMinutes: 15, pausedUntil: null, reason: "Original schedule" };

const operations = [
  {
    name: "profile",
    open: port => openProfileRecovery(port, scope),
    claim: (port, opened) => claimProfileChange(port, opened, draft, signal()),
  },
  {
    name: "availability",
    open: port => openAvailabilityRecovery(port, scope.actorId, scope.storeId),
    claim: (port, opened, send) => executeAvailabilityChange(port, opened, availabilityDraft, signal(), send),
  },
];

for (const operation of operations) {
  test(operation.name + ": a silently lost or altered durable claim cannot authorize dispatch", async () => {
    for (const mode of ["lost", "altered"]) {
      const { port, storage } = fixture();
      const opened = await operation.open(port);
      let sends = 0;
      port.write = async (key, raw) => {
        if (mode === "altered") storage.set(key, raw.replace(/"expectedVersion":3/, '"expectedVersion":4'));
      };
      await assert.rejects(operation.claim(port, opened, async () => { sends++; }), /RECOVERY_UNCONFIRMED/);
      assert.equal(sends, 0);
    }
  });

  test(operation.name + ": changed bytes while preparing a claim cannot be overwritten", async () => {
    const { port, storage } = fixture();
    const opened = await operation.open(port);
    const digest = port.digest;
    const changed = '{"foreign":"generation"}';
    port.digest = async value => { storage.set(opened.key, changed); return digest(value); };
    let sends = 0;
    await assert.rejects(operation.claim(port, opened, async () => { sends++; }), /RECOVERY_CHANGED/);
    assert.equal(storage.get(opened.key), changed);
    assert.equal(sends, 0);
  });

  test(operation.name + ": lost write acknowledgement retains the original identity for a later retry", async () => {
    const { port, storage } = fixture();
    const opened = await operation.open(port);
    const write = port.write;
    let sends = 0;
    port.write = async (key, raw) => { await write(key, raw); throw Error("Lost storage acknowledgement"); };
    await assert.rejects(operation.claim(port, opened, async () => { sends++; }), /Lost storage acknowledgement/);
    assert.equal(sends, 0);
    const original = JSON.parse(storage.get(opened.key)).attempt.operationId;
    port.write = write;
    const retry = await operation.claim(port, await operation.open(port), async command => {
      sends++;
      assert.equal(command.operationId, original);
    });
    if (operation.name === "profile") assert.equal(retry.command.operationId, original);
    else assert.equal(sends, 1);
  });
}

test("profile settlement must read back its terminal marker before acknowledging completion", async () => {
  const { port, storage } = fixture();
  const opened = await openProfileRecovery(port, scope);
  const claimed = await claimProfileChange(port, opened, draft, signal());
  const original = storage.get(opened.key);
  const write = port.write;
  port.write = async () => {};
  await assert.rejects(settleProfileChange(port, claimed.recovery), /PROFILE_RECOVERY_UNCONFIRMED/);
  assert.equal(storage.get(opened.key), original);
  port.write = write;
  await settleProfileChange(port, claimed.recovery);
  assert.equal((await openProfileRecovery(port, scope)).record.attempt.settled, true);
});

test("availability settlement failure retains the original command and never reports saved", async () => {
  const { port, storage } = fixture();
  const opened = await openAvailabilityRecovery(port, scope.actorId, scope.storeId);
  const write = port.write;
  const sent = [];
  port.write = async (key, raw) => {
    if (!JSON.parse(raw).attempt.settled) await write(key, raw);
  };
  await assert.rejects(executeAvailabilityChange(port, opened, availabilityDraft, signal(), async command => {
    sent.push(command);
  }), /AVAILABILITY_RECOVERY_UNCONFIRMED/);
  assert.equal(JSON.parse(storage.get(opened.key)).attempt.settled, undefined);
  port.write = write;
  assert.equal(await executeAvailabilityChange(port, await openAvailabilityRecovery(port, scope.actorId, scope.storeId),
    availabilityDraft, signal(), async command => { sent.push(command); }), "saved");
  assert.deepEqual(sent[1], sent[0]);
});

test("Store recovery admits detached scope, generation and draft before the lock callback", async () => {
  for (const operation of operations) {
    const { port, storage } = fixture();
    const original = await operation.open(port);
    const mutable = { ...original };
    const selected = operation.name === "profile" ? { ...draft } : { ...availabilityDraft, weekly: availabilityDraft.weekly.map(row => ({ ...row })) };
    let release;
    const lock = port.lock;
    port.lock = (key, action) => new Promise(resolve => { release = () => resolve(lock(key, action)); });
    let sent;
    const work = operation.name === "profile"
      ? claimProfileChange(port, mutable, selected, signal())
      : executeAvailabilityChange(port, mutable, selected, signal(), async command => { sent = command; });
    mutable.key = original.key.replace(/[a-f0-9]$/, original.key.endsWith("a") ? "b" : "a");
    mutable.record = { unexpected: true };
    if (operation.name === "profile") selected.name = "Changed after lock";
    else { selected.reason = "Changed after lock"; selected.weekly[0].opens = 500; }
    release();
    const result = await work;
    const command = operation.name === "profile" ? result.command : sent;
    assert.equal(storage.has(original.key), true);
    assert.equal(storage.has(mutable.key), false);
    assert.equal(command.name ?? command.reason, operation.name === "profile" ? draft.name : availabilityDraft.reason);
    if (operation.name === "availability") assert.deepEqual(command.weekly, availabilityDraft.weekly);
    port.lock = lock;
    let getters = 0;
    const bad = { ...original, get key() { getters++; return original.key; } };
    await assert.rejects(operation.claim(port, bad, async () => assert.fail("unexpected dispatch")), /INVALID/);
    assert.equal(getters, 0);
  }
});
