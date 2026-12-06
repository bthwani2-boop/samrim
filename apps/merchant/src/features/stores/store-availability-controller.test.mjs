import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { DshPublicError, parseStoreOperationalAvailability } from "@bthwani/dsh";
import { withNativeRecoveryLock } from "@bthwani/recovery-lock";
import { createStoreAvailabilityController } from "./store-availability-controller.ts";
import { executeAvailabilityChange, openAvailabilityRecovery } from "./store-command-recovery.ts";

const actorId = "merchant-a", storeId = "store-a";
const snapshot = { storeId, timezone: "Asia/Aden", version: 3, actingActorId: actorId,
  weekly: [{ weekday: 0, opens: 480, closes: 1020 }], preparationMinutes: 15, reason: "previous" };
const turn = () => new Promise(resolve => setImmediate(resolve));
const draft = { expectedVersion: 3, weekly: snapshot.weekly, preparationMinutes: 15,
  pausedUntil: "2026-12-02T00:00:00.000Z", reason: "Original pause" };

function storage() {
  const values = new Map();
  return { values, port: {
    read: async key => values.get(key) ?? null,
    write: async (key, raw) => { values.set(key, raw); },
    lock: (key, action) => withNativeRecoveryLock("android", key, undefined, action),
    digest: async value => createHash("sha256").update(value).digest("hex"), randomUUID,
  } };
}
function fixture(t) {
  const { values, port } = storage(), reads = [], saves = [], listeners = new Set();
  const session = { actorId, role: "merchant", sessionExpiresAt: new Date(Date.now() + 120_000).toISOString() };
  const admitted = { foreground: true, enabled: true, busy: false, session,
    standing: { session, value: { actorId, stores: [{ id: storeId }] } } };
  let parent = { ...admitted, foreground: false };
  const source = { getSnapshot: () => parent, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); } };
  const publish = next => { parent = next; for (const fn of [...listeners]) fn(); };
  const create = () => createStoreAvailabilityController({ actorId, storeId, port,
    read: (id, signal, actor) => new Promise((resolve, reject) => {
      const request = { id, actor, signal, reject, resolve(value) {
        try { request.admitted = parseStoreOperationalAvailability(value, id); resolve(request.admitted); }
        catch (error) { reject(error); }
      } };
      reads.push(request);
    }),
    save: (id, actor, command, signal) => new Promise((resolve, reject) => saves.push({ id, actor, command, signal, resolve, reject })),
  });
  const owner = create(), stop = owner.bindWorkspace(source);
  t.after(stop);
  return { values, port, reads, saves, source, owner, stop, create, admitted, publish, listeners,
    setParent(next) { parent = next; },
    view: owner.getSnapshot,
    async answer(value = snapshot) { await turn(); reads.at(-1).resolve(value); await turn(); },
    async open(value = snapshot) { publish(admitted); await this.answer(value); },
    edit(changes) { owner.edit(owner.getSnapshot(), () => changes); },
  };
}

test("availability renderer consumes the admitted parent and no independent listeners or command state", () => {
  const source = name => readFileSync(new URL(name, import.meta.url), "utf8");
  assert.match(source("./store-availability.tsx"), /controller\.bindWorkspace\(access\)/);
  assert.match(source("./store-availability.tsx"), /useSyncExternalStore\(controller.subscribe, controller.getSnapshot, controller.getServerSnapshot\)/);
  assert.doesNotMatch(source("./store-availability.tsx"), /AppState|addEventListener|new AbortController|useState\(/);
  assert.match(source("./merchant-store-directory.tsx"), /<StoreAvailability[^>]*access=\{access\}/);
});

test("exact recovery metadata retains only fingerprint, version and original pause instant across unknown outcomes", async () => {
  const { values, port } = storage();
  const opened = await openAvailabilityRecovery(port, actorId, storeId);
  let first;
  await assert.rejects(executeAvailabilityChange(port, opened, draft, new AbortController().signal, async command => {
    first = command; throw new DshPublicError(503, "OPERATION_RESULT_UNKNOWN");
  }));
  const raw = [...values.values()][0];
  assert.doesNotMatch(raw, /Original pause|weekly|preparationMinutes|merchant-a|store-a/);
  const pending = await openAvailabilityRecovery(port, actorId, storeId);
  assert.equal(pending.record.pausedUntil, draft.pausedUntil);
  assert.equal(pending.record.expectedVersion, 3);
  assert.equal(pending.record.attempt.operationId, first.operationId);
  let dispatched = false;
  await assert.rejects(executeAvailabilityChange(port, pending, { ...draft, reason: "Different" }, new AbortController().signal, async () => { dispatched = true; }), /MISMATCH/);
  assert.equal(dispatched, false);
  await assert.rejects(executeAvailabilityChange(port, pending, draft, new AbortController().signal, async () => {
    throw new DshPublicError(403, "STORE_OPERATION_FORBIDDEN");
  }));
  assert.deepEqual(await openAvailabilityRecovery(port, actorId, storeId), pending);
  assert.equal(await executeAvailabilityChange(port, pending, { ...draft, expectedVersion: 99, pausedUntil: null },
    new AbortController().signal, async command => assert.deepEqual(command, first)), "saved");
  assert.equal((await openAvailabilityRecovery(port, actorId, storeId)).record.attempt.settled, true);
  assert.equal((await openAvailabilityRecovery(port, actorId, "store-b")).record, null);
  assert.equal((await openAvailabilityRecovery(port, "merchant-b", storeId)).record, null);
});

test("same-key concurrent stale form cannot claim a new operation after receipt; terminal version settles exact generation", async () => {
  const { port } = storage();
  const opened = await openAvailabilityRecovery(port, actorId, storeId);
  const enter = Promise.withResolvers(), release = Promise.withResolvers();
  const first = executeAvailabilityChange(port, opened, draft, new AbortController().signal, async () => {
    enter.resolve(); await release.promise;
  });
  await enter.promise;
  const other = executeAvailabilityChange(port, opened, draft, new AbortController().signal, async () => assert.fail("stale dispatched"));
  const rejected = assert.rejects(other, /CHANGED/);
  release.resolve();
  assert.equal(await first, "saved");
  await rejected;
  const current = await openAvailabilityRecovery(port, actorId, storeId);
  assert.equal(await executeAvailabilityChange(port, current, { ...draft, expectedVersion: 4 }, new AbortController().signal,
    async () => { throw new DshPublicError(409, "STORE_AVAILABILITY_VERSION_CONFLICT"); }), "version");
  assert.equal((await openAvailabilityRecovery(port, actorId, storeId)).record.attempt.settled, true);
});

test("fresh invalid command is rejected; unknown generation cannot be cleared by later policy or malformed rejection", async () => {
  const { port } = storage();
  let opened = await openAvailabilityRecovery(port, actorId, storeId);
  assert.equal(await executeAvailabilityChange(port, opened, draft, new AbortController().signal,
    async () => { throw new DshPublicError(400, "INVALID_OPERATIONAL_CHANGE"); }), "invalid");
  opened = await openAvailabilityRecovery(port, actorId, storeId);
  await assert.rejects(executeAvailabilityChange(port, opened, draft, new AbortController().signal,
    async () => { throw Error("connection lost"); }));
  opened = await openAvailabilityRecovery(port, actorId, storeId);
  for (const [status, code] of [[400, "INVALID_OPERATIONAL_CHANGE"], [409, "OPERATIONAL_POLICY_VERSION_CONFLICT"], [409, "IDEMPOTENCY_KEY_REUSED"]]) {
    await assert.rejects(executeAvailabilityChange(port, opened, draft, new AbortController().signal,
      async () => { throw new DshPublicError(status, code); }));
    assert.deepEqual(await openAvailabilityRecovery(port, actorId, storeId), opened);
  }
});

test("malformed metadata and interrupted persistence cannot admit replacement or dispatch", async () => {
  const { values, port } = storage();
  const opened = await openAvailabilityRecovery(port, actorId, storeId);
  for (const invalid of ["", "{}", '{"expectedVersion":3,"expectedVersion":3}', "[]"]) {
    values.set(opened.key, invalid);
    await assert.rejects(openAvailabilityRecovery(port, actorId, storeId), /INVALID/);
  }
  values.clear();
  const abort = new AbortController(), write = port.write;
  port.write = async (key, value) => { await write(key, value); abort.abort(); };
  await assert.rejects(executeAvailabilityChange(port, opened, draft, abort.signal, async () => assert.fail("aborted dispatch")));
  assert.ok((await openAvailabilityRecovery(port, actorId, storeId)).record);
});

test("actor/Store/foreground withdrawal suppresses old reads, edits and callbacks", async t => {
  const f = fixture(t);
  const initial = f.view();
  f.publish({ ...f.admitted, standing: { ...f.admitted.standing, value: { actorId, stores: [] } } });
  f.publish({ ...f.admitted, session: { ...f.admitted.session, actorId: "other" } });
  assert.equal(f.reads.length, 0);
  f.publish(f.admitted);
  await turn();
  const old = f.reads[0];
  f.publish({ ...f.admitted, foreground: false });
  assert.equal(old.signal.aborted, true);
  old.resolve(snapshot);
  await turn();
  assert.equal(f.view(), initial);
  await f.open();
  const prior = f.view();
  assert.equal(prior.snapshot, f.reads.at(-1).admitted);
  assert.ok(Object.isFrozen(prior.snapshot));
  assert.ok(Object.isFrozen(prior.snapshot.weekly));
  f.edit({ minutes: "٣٠", reason: "first" });
  f.publish({ ...f.admitted, busy: true });
  await f.open();
  f.owner.edit(prior, () => ({ reason: "stale" }));
  await f.owner.commit(prior, false);
  assert.equal(f.view().reason, "");
  assert.equal(f.saves.length, 0);
  f.stop();
  assert.equal(f.listeners.size, 0);
});

test("current pause preserves original absolute timestamp after re-entry; explicit exact recovery and fresh read", async t => {
  const f = fixture(t);
  await f.open();
  f.edit({ minutes: "٣٠", reason: "Original pause" });
  assert.ok(f.owner.canSave(f.view(), false));
  const saving = f.owner.commit(f.view(), false);
  await turn();
  const original = f.saves[0].command;
  f.publish({ ...f.admitted, foreground: false });
  assert.ok(f.saves[0].signal.aborted);
  f.saves[0].reject(new DshPublicError(503, "OPERATION_RESULT_UNKNOWN"));
  await saving;
  assert.equal(f.view().snapshot, null);
  await f.open({ ...snapshot, version: 4 });
  assert.ok(f.view().schedule);
  f.edit({ reason: "changed" });
  await f.owner.commit(f.view(), false);
  assert.equal(f.saves.length, 1);
  assert.match(f.view().notice, /الأصليين/);
  f.edit({ reason: "Original pause" });
  const retry = f.owner.commit(f.view(), false);
  await turn();
  assert.deepEqual(f.saves[1].command, original);
  f.saves[1].resolve();
  await turn();
  await f.answer({ ...snapshot, version: 5, pausedUntil: original.pausedUntil });
  await retry;
  assert.equal(f.view().snapshot.version, 5);
  assert.equal(f.view().recovery.record.attempt.settled, true);
});

test("read failure, invalid draft, schedule preparation, Arabic times and explicit closed week", async t => {
  const f = fixture(t);
  f.publish(f.admitted); await turn();
  f.reads[0].reject(new DshPublicError(403, "STORE_OPERATION_FORBIDDEN"));
  await turn();
  assert.equal(f.view().error, "DENIED");
  const read = f.owner.refresh(f.view());
  await f.answer({ ...snapshot, weekly: null, actingActorId: "" });
  await read;
  f.edit({ minutes: "30", reason: "test" });
  assert.equal(f.owner.canSave(f.view(), false), false);
  f.owner.beginSchedule(f.view());
  assert.equal(f.owner.canSave(f.view(), false), false);
  f.edit({ reason: "test", schedule: { periods: [{ id: "p", weekday: 0, opens: "٨:٠٠", closes: "٢٤:٠٠" }], preparation: "١٥", closedWeek: false } });
  assert.ok(f.owner.canSave(f.view(), false));
  assert.ok(Object.isFrozen(f.view().schedule.periods[0]));
  f.edit({ schedule: { ...f.view().schedule, periods: [], closedWeek: true } });
  const saving = f.owner.commit(f.view(), false);
  await turn();
  assert.deepEqual(f.saves[0].command.weekly, []);
  f.saves[0].resolve();
  await turn();
  await f.answer({ ...snapshot, weekly: [], version: 4 });
  await saving;
  f.owner.beginSchedule(f.view());
  f.owner.cancelSchedule(f.view());
  assert.equal(f.view().schedule, null);
});

test("withdrawn authority before dispatch never calls owner; confirmed retired receipt settles before new owner read", async t => {
  const f = fixture(t);
  await f.open();
  f.edit({ minutes: "30", reason: "test" });
  const un = f.owner.subscribe(() => { if (f.view().saving) f.publish({ ...f.admitted, foreground: false }); });
  await f.owner.commit(f.view(), false);
  un();
  assert.equal(f.saves.length, 0);
  await f.open();
  f.edit({ minutes: "30", reason: "test" });
  const saving = f.owner.commit(f.view(), false);
  await turn();
  f.publish({ ...f.admitted, foreground: false });
  f.publish(f.admitted);
  await turn();
  assert.equal(f.reads.length, 2);
  f.saves[0].resolve();
  await saving;
  await f.answer({ ...snapshot, version: 4 });
  assert.equal(f.view().snapshot.version, 4);
  assert.equal(f.view().recovery.record.attempt.settled, true);
});

test("recovery canonicalizes window ordering and fails closed on bad scope, fingerprint or metadata", async () => {
  const { values, port } = storage();
  await assert.rejects(openAvailabilityRecovery(port, "", storeId), /INVALID/);
  await assert.rejects(openAvailabilityRecovery(port, actorId, "invalid/store"), /INVALID/);
  const opened = await openAvailabilityRecovery(port, actorId, storeId);
  const realDigest = port.digest;
  port.digest = async () => "invalid";
  await assert.rejects(openAvailabilityRecovery(port, actorId, storeId), /INVALID/);
  await assert.rejects(executeAvailabilityChange(port, opened, draft, new AbortController().signal, async () => assert.fail()), /INVALID/);
  port.digest = realDigest;
  const windows = [{ weekday: 4, opens: 0, closes: 60 }, ...snapshot.weekly, { weekday: 0, opens: 0, closes: 60 }];
  let original;
  await assert.rejects(executeAvailabilityChange(port, opened, { ...draft, weekly: windows }, new AbortController().signal, async command => {
    original = command; throw Error("lost");
  }));
  const current = await openAvailabilityRecovery(port, actorId, storeId);
  await executeAvailabilityChange(port, current, { ...draft, weekly: [...windows].reverse() }, new AbortController().signal,
    async command => assert.deepEqual(command, original));
  const raw = JSON.parse(values.get(opened.key));
  for (const invalid of [
    { ...raw, expectedVersion: 0 }, { ...raw, expectedVersion: Number.MAX_SAFE_INTEGER },
    { ...raw, pausedUntil: "bad" }, { ...raw, attempt: null },
    { ...raw, attempt: { ...raw.attempt, fingerprint: "bad" } }, { ...raw, extra: 1 },
  ]) {
    values.set(opened.key, JSON.stringify(invalid));
    await assert.rejects(openAvailabilityRecovery(port, actorId, storeId), /INVALID/);
  }
});

test("sub-millisecond owner pause remains active until its exact expiry", async t => {
  const now = Date.parse("2026-12-07T00:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now });
  const f = fixture(t);
  await f.open({ ...snapshot, pausedUntil: "2026-12-07T00:00:00.000001Z" });
  f.edit({ reason: "Resume" });
  assert.equal(f.owner.canSave(f.view(), true), true);
  t.mock.timers.setTime(now + 1);
  assert.equal(f.owner.canSave(f.view(), true), false);
  const shown = f.view();
  await f.owner.commit(shown, true);
  assert.equal(f.saves.length, 0);
  assert.notEqual(f.view(), shown, "stale intent republishes the current view for explicit review");
  assert.ok(f.view().notice);
});

test("valid resume and schedule preserve explicit pause intent; reject stale displayed pause, invalid time or overlapping windows", async t => {
  const f = fixture(t);
  const paused = { ...snapshot, pausedUntil: new Date(Date.now() + 120_000).toISOString() };
  await f.open(paused);
  f.edit({ reason: "Resume" });
  assert.equal(f.owner.canSave(f.view(), false), false);
  assert.ok(f.owner.canSave(f.view(), true));
  f.owner.beginSchedule(f.view());
  f.edit({ reason: "Schedule", schedule: { ...f.view().schedule, preparation: "1441" } });
  assert.equal(f.owner.canSave(f.view(), true), false);
  const period = { id: "p", weekday: 0, opens: "25:00", closes: "08:00" };
  for (const [opens, closes] of [["25:00","08:00"], ["24:00","08:00"], ["08:00","08:00"], ["08:70","10:00"], ["08:00","bad"]]) {
    f.edit({ schedule: { periods: [{ ...period, opens, closes }], preparation: "0", closedWeek: false } });
    assert.equal(f.owner.canSave(f.view(), true), false);
  }
  f.edit({ schedule: { periods: [
    { ...period, opens: "08:00", closes: "10:00" },
    { ...period, id: "q", opens: "09:00", closes: "11:00" }], preparation: "0", closedWeek: false } });
  assert.equal(f.owner.canSave(f.view(), true), false);
  f.edit({ schedule: { periods: [{ ...period, opens: "23:00", closes: "02:00" }], preparation: "0", closedWeek: false } });
  const saving = f.owner.commit(f.view(), true);
  await turn();
  assert.equal(f.saves[0].command.pausedUntil, paused.pausedUntil);
  assert.deepEqual(f.saves[0].command.weekly, [{ weekday: 0, opens: 1380, closes: 120 }]);
  f.saves[0].reject(new DshPublicError(409, "STORE_AVAILABILITY_VERSION_CONFLICT"));
  await turn();
  await f.answer({ ...paused, version: 4 });
  await saving;
  assert.match(f.view().notice, /إصدار/);
  f.edit({ reason: "Resume" });
  const resume = f.owner.commit(f.view(), true);
  await turn();
  assert.equal(f.saves[1].command.pausedUntil, null);
  f.saves[1].reject(new DshPublicError(400, "INVALID_OPERATIONAL_CHANGE"));
  await turn();
  await f.answer({ ...paused, version: 4 });
  await resume;
  assert.match(f.view().notice, /رفض/);
});

test("owner read errors, mismatched Store, stale refresh and interrupted save hide data until explicit owner read", async t => {
  const f = fixture(t);
  const hidden = f.view();
  await f.owner.refresh(hidden);
  f.owner.beginSchedule(hidden);
  f.publish(f.admitted);
  const loading = f.view();
  await f.owner.refresh(loading);
  await f.answer({ ...snapshot, storeId: "other-store" });
  assert.equal(f.view().error, "UNAVAILABLE");
  assert.equal(f.view().snapshot, null);
  const reloading = f.owner.refresh(f.view());
  await f.answer();
  await reloading;
  for (const minutes of ["", "0", "a", "1000000"]) {
    f.edit({ minutes, reason: "test" });
    assert.equal(f.owner.canSave(f.view(), false), false);
  }
  f.edit({ minutes: "30", reason: "" });
  assert.equal(f.owner.canSave(f.view(), false), false);
  f.edit({ reason: "test" });
  const attempt = f.owner.commit(f.view(), false);
  await turn();
  await f.owner.refresh(f.view());
  await f.owner.commit(f.view(), false);
  assert.equal(f.saves.length, 1);
  f.saves[0].reject(new DshPublicError(503, "OPERATION_RESULT_UNKNOWN"));
  await turn();
  await f.answer();
  await attempt;
  assert.ok(f.view().recovery.record && !f.view().recovery.record.attempt.settled);
  assert.match(f.view().notice, /لم تتأكد/);
  f.owner.cancelSchedule(f.view());
  assert.ok(f.view().schedule);
  f.owner.beginSchedule(f.view());
  assert.ok(f.view().schedule);
});

test("subscription failure, stale stop and reentrant edit cannot cross replacement visit", async t => {
  const f = fixture(t);
  assert.throws(() => f.owner.bindWorkspace(f.source), /STORE_VIEW_ALREADY_BOUND/);
  const retained = [...f.listeners][0];
  f.stop();
  assert.throws(() => f.owner.bindWorkspace({ getSnapshot: f.source.getSnapshot, subscribe() { throw Error("setup failed"); } }), /setup failed/);
  const cleanup = f.owner.bindWorkspace(f.source);
  t.after(cleanup);
  await f.open();
  const current = f.view();
  retained();
  f.stop();
  assert.equal(f.view(), current);
  f.owner.edit(current, () => {
    f.publish({ ...f.admitted, foreground: false });
    return { reason: "stale input" };
  });
  assert.equal(f.view().foreground, false);
  assert.equal(f.view().reason, "");
  await f.open();
  cleanup();
  assert.equal(f.view(), f.owner.getServerSnapshot());
});

test("withdrawal during metadata persistence or before reading never dispatches a command", async t => {
  const f = fixture(t);
  const unsub = f.owner.subscribe(() => {
    if (f.view().loading) f.publish({ ...f.admitted, foreground: false });
  });
  f.publish(f.admitted);
  await turn();
  assert.equal(f.reads.length, 0);
  unsub();
  await f.open();
  const write = f.port.write;
  f.port.write = async (key, raw) => {
    await write(key, raw);
    f.setParent({ ...f.admitted, foreground: false });
  };
  f.edit({ minutes: "30", reason: "test" });
  await f.owner.commit(f.view(), false);
  assert.equal(f.saves.length, 0);
  assert.ok((await openAvailabilityRecovery(f.port, actorId, storeId)).record);
  f.publish({ ...f.admitted, foreground: false });
  assert.equal(f.view().snapshot, null);
});

test("availability recovery rejects noncanonical calendar values before admitting stored metadata", async () => {
  const { values, port } = storage();
  const opened = await openAvailabilityRecovery(port, actorId, storeId);
  const attempt = { operationId: randomUUID(), fingerprint: "a".repeat(64) };
  for (const pausedUntil of ["2099-02-30T12:00:00Z", "2099-01-01", "2099-01-01T24:00:00Z", "2099-01-01T00:00:00", "2099-01-01T00:00:00Z\n"]) {
    const raw = JSON.stringify({ expectedVersion: 3, pausedUntil, attempt });
    values.set(opened.key, raw);
    await assert.rejects(openAvailabilityRecovery(port, actorId, storeId), /AVAILABILITY_RECOVERY_INVALID/);
    assert.equal(values.get(opened.key), raw);
  }
  const pausedUntil = "2099-01-01T00:00:00.123456789012+03:00";
  values.set(opened.key, JSON.stringify({ expectedVersion: 3, pausedUntil, attempt }));
  assert.equal((await openAvailabilityRecovery(port, actorId, storeId)).record.pausedUntil, pausedUntil);
});

test("a same-family replacement workspace visit cannot retain the old availability projection", async t => {
  const f = fixture(t);
  const first = { ...f.admitted, visit: {} };
  f.publish(first);
  await f.answer();
  const retained = f.view();
  const replacement = { ...first, visit: {} };
  f.setParent(replacement);
  assert.equal(f.view().snapshot, null);
  f.publish(replacement);
  await turn();
  assert.equal(f.reads[0].signal.aborted, true);
  assert.equal(f.reads.length, 2);
  await f.answer({ ...snapshot, version: 4 });
  f.owner.edit(retained, () => ({ reason: "stale edit" }));
  assert.equal(f.view().reason, "");
});
