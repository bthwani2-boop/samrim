import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { DshPublicError } from "@bthwani/dsh";
import { withNativeRecoveryLock } from "@bthwani/recovery-lock";
import { openProfileRecovery } from "./store-command-recovery.ts";
import { createStoreProfileController } from "./store-profile-controller.ts";

test("Store profile uses the current parent admission rather than an independent effect lifetime", () => {
  const screen = readFileSync(new URL("./store-profile.tsx", import.meta.url), "utf8");
  const directory = readFileSync(new URL("./merchant-store-directory.tsx", import.meta.url), "utf8");
  assert.match(directory, /<StoreProfile\s+[^>]*access=\{access\}/);
  assert.match(screen, /controller\.bindWorkspace\(access\)/);
  assert.match(screen, /useSyncExternalStore\(controller\.subscribe, controller\.getSnapshot, controller\.getServerSnapshot\)/);
  assert.doesNotMatch(screen, /new AbortController|useRef\(/);
});

const actorId = "merchant-a", storeId = "store-a";
const profile = Object.freeze({ actorId, storeId, name: "Original Store", description: "Original description", version: 3, published: false });
const turn = () => new Promise(resolve => setImmediate(resolve));

function fixture(t, overrides = {}) {
  const storage = new Map(), reads = [], writes = [], listeners = new Set();
  const port = {
    read: async key => storage.get(key) ?? null,
    write: async (key, value) => { storage.set(key, value); },
    lock: (key, action) => withNativeRecoveryLock("android", key, undefined, action),
    digest: async value => createHash("sha256").update(value).digest("hex"),
    randomUUID,
  };
  const session = { actorId, role: "merchant", sessionExpiresAt: new Date(Date.now() + 120_000).toISOString() };
  const admitted = { foreground: true, enabled: true, busy: false, session,
    standing: { session, value: { actorId, stores: [{ id: storeId }] } } };
  let parent = { ...admitted, foreground: false };
  const source = { getSnapshot: () => parent, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); } };
  const publish = next => { parent = next; for (const fn of [...listeners]) fn(); };
  const owner = createStoreProfileController({
    actorId, storeId, recoveryPort: port,
    read: (id, actor, signal) => new Promise((resolve, reject) => reads.push({ id, actor, signal, resolve, reject })),
    save: (id, actor, command, signal) => new Promise((resolve, reject) => writes.push({ id, actor, command, signal, resolve, reject })),
    ...overrides,
  });
  const stop = owner.bindWorkspace(source);
  t.after(stop);
  return { port, storage, reads, writes, listeners, admitted, publish, source, owner, stop,
    view: owner.getSnapshot, async answer(value = profile) { await turn(); assert.ok(reads.at(-1)); reads.at(-1).resolve(value); await turn(); },
    async open(value = profile) { publish(admitted); await this.answer(value); },
    edit(name = "New Store") { owner.edit(owner.getSnapshot(), "name", name); },
    async recovery() { return openProfileRecovery(port, { actorId, storeId }); },
  };
}

test("only verified current actor and Store admit reads; old replies and inputs cannot cross concealment", async t => {
  const f = fixture(t);
  const initial = f.view();
  assert.equal(f.owner.getServerSnapshot(), initial);
  assert.equal(f.reads.length, 0);
  f.publish({ ...f.admitted, busy: true });
  f.publish({ ...f.admitted, standing: { ...f.admitted.standing, value: { actorId, stores: [{ id: "other-store" }] } } });
  f.publish({ ...f.admitted, session: { ...f.admitted.session, actorId: "foreign" } });
  assert.equal(f.reads.length, 0);
  f.publish(f.admitted); await turn();
  const old = f.reads[0];
  assert.equal(old.actor, actorId);
  assert.equal(old.id, storeId);
  f.publish({ ...f.admitted, foreground: false });
  assert.equal(old.signal.aborted, true);
  old.resolve(profile);
  await turn();
  assert.equal(f.view(), initial);
  await f.open();
  const admittedView = f.view();
  assert.ok(Object.isFrozen(admittedView));
  assert.equal(admittedView.profile, profile);
  f.edit();
  const oldEdited = f.view();
  f.publish({ ...f.admitted, enabled: false });
  assert.equal(f.view(), initial);
  await f.owner.commit(oldEdited);
  await f.open();
  f.owner.edit(admittedView, "name", "Foreign retained input");
  await f.owner.commit(oldEdited);
  assert.equal(f.view().name, profile.name);
  assert.equal(f.writes.length, 0);
  f.stop();
  assert.equal(f.listeners.size, 0);
  f.publish(f.admitted);
  assert.equal(f.reads.length, 3);
});

test("uncertain save retains exact original generation through blur and publication, not private payload", async t => {
  const f = fixture(t);
  await f.open();
  f.edit();
  const saving = f.owner.commit(f.view());
  await turn();
  const first = f.writes[0];
  assert.equal(first.command.expectedVersion, 3);
  f.publish({ ...f.admitted, foreground: false });
  assert.equal(first.signal.aborted, true);
  first.reject(new DshPublicError(503, "OPERATION_RESULT_UNKNOWN"));
  await saving;
  assert.equal(f.view().profile, null);
  assert.equal(f.view().name, "");
  assert.doesNotMatch([...f.storage.values()].join(""), /Original|New Store|merchant-a|store-a/);
  const newer = { ...profile, version: 4, published: true };
  await f.open(newer);
  assert.equal(f.view().recovery.record.attempt.operationId, first.command.operationId);
  assert.equal(f.view().recovery.record.expectedVersion, 3);
  f.edit("Wrong original");
  await f.owner.commit(f.view());
  assert.equal(f.writes.length, 1);
  assert.match(f.view().message, /الأصليين/);
  f.edit();
  const retry = f.owner.commit(f.view());
  await turn();
  assert.deepEqual(f.writes[1].command, first.command);
  f.writes[1].reject(new DshPublicError(403, "STORE_PROFILE_PUBLISHED"));
  await turn();
  await f.answer(newer);
  await retry;
  assert.notEqual((await f.recovery()).record.attempt.settled, true);
  f.edit();
  const replay = f.owner.commit(f.view());
  await turn();
  assert.deepEqual(f.writes[2].command, first.command);
  f.writes[2].resolve({ profile: { ...newer, published: false, name: "New Store" }, replay: true });
  await turn();
  await f.answer(newer);
  await replay;
  assert.equal((await f.recovery()).record.attempt.settled, true);
  assert.equal(f.owner.editable(f.view()), false);
});

test("confirmed retired save settles its exact recovery but cannot publish old data or refresh the parent", async t => {
  const f = fixture(t);
  await f.open();
  f.edit();
  let updated = 0;
  const pending = f.owner.commit(f.view(), () => updated++);
  await turn();
  const dispatched = f.writes[0];
  f.publish({ ...f.admitted, foreground: false });
  dispatched.resolve({ profile: { ...profile, version: 4, name: "New Store" }, replay: false });
  await pending;
  assert.equal(updated, 0);
  assert.equal(f.reads.length, 1);
  assert.equal(f.view().profile, null);
  assert.equal((await f.recovery()).record.attempt.settled, true);
  await f.open({ ...profile, version: 4, name: "New Store" });
  assert.equal(f.view().name, "New Store");
});

test("retirement during publication prevents dispatch and keeps stale input out of replacement visit", async t => {
  const f = fixture(t);
  const unsub = f.owner.subscribe(() => {
    if (f.view().loading) f.publish({ ...f.admitted, foreground: false });
  });
  f.publish(f.admitted);
  assert.equal(f.reads.length, 0);
  unsub();
  await f.open();
  f.edit();
  const previous = f.view();
  const stop = f.owner.subscribe(() => {
    if (f.view().saving) f.publish({ ...f.admitted, foreground: false });
  });
  await f.owner.commit(previous);
  stop();
  assert.equal(f.writes.length, 0);
  assert.equal(f.storage.size, 0);
  assert.equal(f.view().foreground, false);
  await f.open();
  f.owner.edit(previous, "description", "Late private input");
  assert.equal(f.view().description, profile.description);
});

test("current explicit refresh and version conflict read the owner; failure conceals and preserves pending identity", async t => {
  const f = fixture(t);
  f.publish(f.admitted); await turn();
  f.reads[0].reject(new Error("unavailable"));
  await turn();
  assert.equal(f.view().profile, null);
  assert.match(f.view().message, /تعذّر/);
  const retry = f.owner.refresh(f.view());
  await f.answer();
  await retry;
  f.edit();
  const save = f.owner.commit(f.view());
  await turn();
  f.writes[0].reject(new DshPublicError(409, "STORE_PROFILE_VERSION_CONFLICT"));
  await turn();
  f.reads.at(-1).reject(new Error("readback failed"));
  await save;
  assert.equal(f.view().profile, null);
  assert.equal((await f.recovery()).record.attempt.settled, true);
  assert.match(f.view().message, /حُسمت/);
  const refresh = f.owner.refresh(f.view());
  await f.answer({ ...profile, version: 5 });
  await refresh;
  assert.equal(f.view().profile.version, 5);
  f.edit();
  const uncertain = f.owner.commit(f.view());
  await turn();
  f.writes[1].reject(new DshPublicError(403, "STORE_OPERATION_FORBIDDEN"));
  await uncertain;
  assert.equal(f.view().profile, null);
  assert.notEqual((await f.recovery()).record.attempt.settled, true);
});

test("subscription teardown and setup failure cannot resurrect a retired profile", async t => {
  const f = fixture(t);
  assert.throws(() => f.owner.bindWorkspace(f.source), /STORE_VIEW_ALREADY_BOUND/);
  const retained = [...f.listeners][0];
  f.stop();
  assert.throws(() => f.owner.bindWorkspace({
    getSnapshot: f.source.getSnapshot, subscribe() { throw Error("setup failed"); },
  }), /setup failed/);
  const cleanup = f.owner.bindWorkspace(f.source);
  t.after(cleanup);
  f.publish(f.admitted);
  await f.answer();
  const current = f.view();
  retained();
  f.stop();
  assert.equal(f.view(), current);
  cleanup();
  assert.equal(f.view().foreground, false);
});

test("invalid, unchanged, stale and busy forms never claim another command", async t => {
  const f = fixture(t);
  const initial = f.view();
  await f.owner.refresh(initial);
  await f.owner.commit(initial);
  assert.equal(f.owner.canSave(initial), false);
  f.publish(f.admitted);
  const loading = f.view();
  await f.owner.refresh(loading); await turn();
  assert.equal(f.reads.length, 1);
  await f.answer();
  assert.equal(f.owner.canSave(f.view()), false);
  await f.owner.commit(f.view());
  f.edit("   ");
  assert.equal(f.owner.canSave(f.view()), false);
  await f.owner.commit(f.view());
  assert.equal(f.storage.size, 0);
  f.edit("Original Store");
  f.owner.edit(f.view(), "description", "New description");
  const valid = f.view();
  assert.equal(f.owner.canSave(valid), true);
  const writing = f.owner.commit(valid);
  await turn();
  const busy = f.view();
  await f.owner.refresh(busy);
  await f.owner.commit(busy);
  f.owner.edit(valid, "name", "Late edit");
  assert.equal(f.writes.length, 1);
  assert.equal(f.view().name, "Original Store");
  f.writes[0].reject(new Error("interruption"));
  await writing;
  assert.equal(f.view().profile, null);
  assert.equal((await f.recovery()).record.attempt.settled, undefined);
});

test("interruption during metadata claim preserves recovery without dispatch; old read errors are silent", async t => {
  const f = fixture(t);
  f.publish(f.admitted); await turn();
  const prior = f.reads[0];
  f.publish({ ...f.admitted, foreground: false });
  await f.open();
  prior.reject(Error("retired read failed"));
  await turn();
  assert.equal(f.view().profile, profile);
  const originalWrite = f.port.write;
  f.port.write = async (key, value) => {
    await originalWrite(key, value);
    f.publish({ ...f.admitted, foreground: false });
  };
  f.edit();
  await f.owner.commit(f.view());
  assert.equal(f.writes.length, 0);
  assert.equal(f.view().foreground, false);
  assert.ok((await f.recovery()).record);
});

test("retired receipt readback cannot replace a new admitted visit or invoke old parent refresh", async t => {
  const f = fixture(t);
  await f.open();
  f.edit();
  let updated = 0;
  const saving = f.owner.commit(f.view(), () => updated++);
  await turn();
  f.writes[0].resolve({ profile: { ...profile, version: 4, name: "New Store" }, replay: false });
  await turn();
  const oldRead = f.reads.at(-1);
  f.publish({ ...f.admitted, foreground: false });
  assert.equal(oldRead.signal.aborted, true);
  await f.open({ ...profile, version: 5, name: "Current Store" });
  oldRead.resolve({ ...profile, version: 4, name: "Old Store" });
  await saving;
  assert.equal(updated, 0);
  assert.equal(f.view().name, "Current Store");
});

test("a replacement admitted workspace visit retires the old Store profile read and edit", async t => {
  const f = fixture(t);
  const first = { ...f.admitted, visit: {} };
  f.publish(first);
  await f.answer();
  const retained = f.view();
  const replacement = { ...first, visit: {} };
  f.publish(replacement);
  assert.equal(f.reads[0].signal.aborted, true);
  await turn();
  assert.equal(f.reads.length, 2);
  assert.equal(f.view().profile, null);
  await f.answer({ ...profile, version: 4, name: "Fresh Store" });
  f.owner.edit(retained, "name", "Old edit");
  await f.owner.commit(retained);
  assert.equal(f.view().name, "Fresh Store");
  assert.equal(f.writes.length, 0);
});

test("replacement Store session receipt retires profile just as the canonical Store lease does", async t => {
  const f = fixture(t);
  const first = { ...f.admitted, visit: {} };
  f.publish(first); await f.answer();
  const retained = f.view();
  const session = { ...first.session };
  f.publish({ ...first, session, standing: { ...first.standing, session } });
  assert.equal(f.reads[0].signal.aborted, true);
  assert.equal(f.view().profile, null);
  await f.answer();
  f.owner.edit(retained, "name", "retired");
  assert.equal(f.view().name, profile.name);
});

test("a replacement profile visit cannot reopen a command while its earlier dispatch is unresolved", async t => {
  const f = fixture(t);
  await f.open(); f.edit();
  const pending = f.owner.commit(f.view());
  await turn();
  const sent = f.writes[0];
  try {
    f.publish({ ...f.admitted, foreground: false });
    f.publish(f.admitted);
    await turn();
    assert.equal(f.reads.length, 1);
    assert.equal(f.view().loading, true);
    assert.equal(f.view().recovery, null);
    assert.equal(f.writes.length, 1);
  } finally {
    sent.reject(new DshPublicError(503, "OPERATION_RESULT_UNKNOWN"));
    await pending; await turn();
  }
  assert.equal(f.reads.length, 2);
  await f.answer({ ...profile, version: 4 });
  assert.equal(f.view().recovery.record.attempt.operationId, sent.command.operationId);
});
