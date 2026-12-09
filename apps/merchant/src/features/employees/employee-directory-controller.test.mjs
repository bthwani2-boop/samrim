import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { DshPublicError } from "@bthwani/dsh";
import { IdentityClientError } from "@bthwani/identity";
import { withNativeRecoveryLock } from "@bthwani/recovery-lock";
import { createEmployeeDirectoryController } from "./employee-directory-controller.ts";

const actor = "fixture-merchant-a";
const id = "00000000-0000-4000-8000-000000000001";
const draft = { displayName: "Synthetic employee", department: "Operations", jobTitle: "Coordinator", startDate: "2026-01-01" };
const employee = { id, ...draft, endDate: null, version: 1 };
const detail = { employee, audit: { employeeId: id, registeredByActorId: actor, recordedAt: "2026-11-24T18:00:00Z" } };
const turn = () => new Promise(resolve => setImmediate(resolve));

function readReceipt(read) {
  return async (...args) => {
    const value = await read(...args);
    return value && "expiresAt" in value ? value : { value, expiresAt: Date.parse(args.at(-1).sessionExpiresAt) };
  };
}
function controller(options) {
  return createEmployeeDirectoryController({ ...options,
    readEmployees: readReceipt(options.readEmployees),
    readEmployeeDetail: readReceipt(options.readEmployeeDetail),
    readEmployeeHistory: readReceipt(options.readEmployeeHistory),
  });
}
async function fixture(t, changes = {}) {
  const stored = new Map();
  const calls = [];
  const options = {
    actorId: actor, storeId: "store-a",
    recoveryPort: {
      read: async key => stored.get(key) ?? null,
      write: async (key, value) => { stored.set(key, value); },
      lock: (key, action, signal) => withNativeRecoveryLock("android", key, signal, action),
      digest: async value => createHash("sha256").update(value).digest("hex"),
      randomUUID,
    },
    readEmployees: async (_actor, _store, _signal, cursor, filter) => {
      calls.push({ cursor, filter });
      return { items: [employee], nextCursor: null };
    },
    readEmployeeDetail: async () => detail,
    readEmployeeHistory: async () => ({ items: [], nextBeforeVersion: null }),
    correctEmployeeProfile: async () => { throw new Error("unexpected correction"); },
    saveEmployee: async (_actor, _store, input) => { calls.push(input); return id; },
  };
  const c = controller({ ...options, ...changes });
  const session = { actorId: actor, role: "merchant", sessionExpiresAt: new Date(Date.now() + 120000).toISOString() };
  const admitted = { foreground: true, enabled: true, busy: false, visit: {}, session,
    standing: { session, value: { actorId: actor, stores: [{ id: "store-a" }] } } };
  let parent = admitted;
  const listeners = new Set();
  const source = { getSnapshot: () => parent, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); } };
  const publish = next => { parent = next; for (const fn of [...listeners]) fn(); };
  function bind(foreground = true) {
    parent = { ...admitted, foreground, visit: {} };
    return c.bindWorkspace(source);
  }
  const suspend = () => publish({ ...parent, foreground: false });
  const resume = async () => {
    publish(parent.foreground ? parent : { ...admitted, visit: {} });
    await turn();
  };
  const unmount = bind();
  t.after(unmount);
  await turn();
  const view = () => c.getSnapshot();
  const edit = () => { for (const [key, value] of Object.entries(draft)) c.edit(view(), key, value); };
  return { c, view, edit, calls, stored, options, unmount, source, bind, suspend, resume };
}

test("directory preserves filter on refresh and paging and rejects stale actions", async t => {
  const f = await fixture(t);
  const stale = f.view();
  await f.c.selectFilter(stale, "NO_END_DATE");
  assert.equal(f.view().endState, "NO_END_DATE");
  await f.c.openDetail(f.view(), id);
  assert.deepEqual(f.view().detail, detail);
  f.c.closeDetail(f.view());
  assert.equal(f.view().detail, null);
  await f.c.selectFilter(stale, "HAS_END_DATE");
  await f.c.refresh();
  assert.deepEqual(f.calls.map(x => x.filter), [undefined, "NO_END_DATE", "NO_END_DATE"]);
  assert.equal(f.view().ready, true);
  await f.c.selectFilter(f.view(), undefined);
  assert.equal(f.view().endState, undefined);
  assert.equal(f.calls.at(-1).filter, undefined);
});

test("storage failure after persisting a claim blocks replacement and preserves the opaque generation", async t => {
  const stored = new Map();
  const f = await fixture(t, { recoveryPort: {
    read: async key => stored.get(key) ?? null,
    write: async (key, value) => { stored.set(key, value); throw Error("synthetic storage failure"); },
    lock: (key, action, signal) => withNativeRecoveryLock("android", key, signal, action),
    digest: async value => createHash("sha256").update(value).digest("hex"), randomUUID,
  } });
  f.edit();
  await f.c.save(f.view());
  assert.equal(f.view().recovery, null);
  assert.equal(f.view().busy, false);
  assert.equal(f.calls.length, 1);
  const raw = [...stored.values()][0];
  assert.equal(Object.keys(JSON.parse(raw)).length, 2);
  await f.c.save(f.view());
  assert.equal([...stored.values()][0], raw);
  assert.equal(f.calls.length, 1);
});

test("confirmed owner result survives a local settlement failure and blocks a new generation", async t => {
  const stored = new Map();
  const f = await fixture(t, { recoveryPort: {
    read: async key => stored.get(key) ?? null,
    write: async (key, value) => { if (JSON.parse(value).settled) throw Error("settlement failure"); stored.set(key, value); },
    lock: (key, action, signal) => withNativeRecoveryLock("android", key, signal, action),
    digest: async value => createHash("sha256").update(value).digest("hex"), randomUUID,
  } });
  f.edit();
  await f.c.save(f.view());
  assert.equal(f.view().outcome, "confirmed");
  assert.equal(f.view().recovery, null);
  assert.equal(f.view().draft.displayName, "");
  assert.equal(JSON.parse([...stored.values()][0]).settled, undefined);
  assert.equal(f.calls.filter(x => x.operationId).length, 1);
});

test("unknown result replays the original command; replay rejection cannot settle it", async t => {
  const writes = [];
  const f = await fixture(t, { saveEmployee: async (_actor, _store, input) => {
    writes.push(input);
    throw new DshPublicError(writes.length === 1 ? 503 : 400, writes.length === 1 ? "OPERATION_RESULT_UNKNOWN" : "EMPLOYEE_REGISTRATION_INVALID");
  } });
  f.edit();
  await f.c.save(f.view());
  assert.equal(f.view().outcome, "unknown");
  assert.equal(f.view().locked, true);
  f.c.edit(f.view(), "displayName", "changed");
  await f.c.save(f.view());
  assert.deepEqual(writes[0], writes[1]);
  assert.equal(f.view().outcome, "unknown");
  assert.equal(JSON.parse([...f.stored.values()][0]).settled, undefined);
});

test("initial invalid settles and allows correction; denial hides directory and preserves pending identity", async t => {
  const writes = [];
  const f = await fixture(t, { saveEmployee: async (_actor, _store, input) => {
    writes.push(input);
    if (writes.length === 1) throw new DshPublicError(400, "EMPLOYEE_REGISTRATION_INVALID");
    throw new IdentityClientError(401, "UNAUTHORIZED");
  } });
  f.edit();
  await f.c.save(f.view());
  assert.equal(f.view().outcome, "invalid");
  assert.equal(JSON.parse([...f.stored.values()][0]).settled, true);
  f.c.edit(f.view(), "displayName", "Corrected");
  await f.c.save(f.view());
  assert.notEqual(writes[0].operationId, writes[1].operationId);
  assert.equal(f.view().outcome, "denied");
  assert.equal(f.view().ready, false);
  assert.deepEqual(f.view().items, []);
  assert.equal(f.view().draft.displayName, "");
  assert.equal(JSON.parse([...f.stored.values()][0]).settled, undefined);
});

test("unmount while waiting for a real recovery lock prevents claim and dispatch", async t => {
  const f = await fixture(t);
  f.edit();
  const key = f.view().recovery.key;
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const held = withNativeRecoveryLock("android", key, undefined, async () => { entered.resolve(); await release.promise; });
  await entered.promise;
  const save = f.c.save(f.view());
  await turn();
  f.unmount();
  release.resolve();
  await held;
  await save;
  assert.equal(f.stored.size, 0);
  assert.equal(f.calls.filter(x => x.operationId).length, 0);
});

test("a confirmed receipt after departure settles only its original generation; stale directory cannot reappear", async t => {
  const receipt = Promise.withResolvers();
  const started = Promise.withResolvers();
  const f = await fixture(t, { saveEmployee: async () => { started.resolve(); return receipt.promise; } });
  f.edit();
  const saving = f.c.save(f.view());
  await started.promise;
  f.unmount();
  receipt.resolve(id);
  await saving;
  assert.equal(JSON.parse([...f.stored.values()][0]).settled, true);
  assert.equal(f.view().ready, false);
  assert.deepEqual(f.view().items, []);
});

test("focus refresh during dispatched write hides data without cancelling the operation", async t => {
  const receipt = Promise.withResolvers();
  const started = Promise.withResolvers();
  let signal;
  const f = await fixture(t, { saveEmployee: async (_actor, _store, _input, s) => { signal = s; started.resolve(); return receipt.promise; } });
  f.edit();
  const saving = f.c.save(f.view());
  await started.promise;
  await f.c.refresh();
  assert.equal(f.view().ready, false);
  assert.deepEqual(f.view().items, []);
  assert.equal(signal.aborted, false);
  receipt.resolve(id);
  await saving;
  assert.equal(f.view().outcome, "confirmed");
  assert.equal(f.view().ready, true);
  assert.equal(JSON.parse([...f.stored.values()][0]).settled, true);
});

test("mount, subscription, continuation and stale action boundaries use one snapshot", async t => {
  const calls = [];
  const nextId = "00000000-0000-4000-8000-000000000002";
  const f = await fixture(t, { readEmployees: async (_actor, _store, _signal, cursor, filter) => {
    calls.push({ cursor, filter });
    return cursor ? { items: [{ ...employee, id: nextId }], nextCursor: null } : { items: [employee], nextCursor: id };
  } });
  const server = f.c.getServerSnapshot();
  assert.equal(server.ready, false);
  assert.throws(() => f.c.bindWorkspace(f.source), /already mounted/);
  let notices = 0;
  const stop = f.c.subscribe(() => notices++);
  await f.c.selectFilter(f.view(), "HAS_END_DATE");
  const page = f.view();
  await f.c.loadMore(page);
  assert.deepEqual(f.view().items.map(x => x.id), [id, nextId]);
  assert.deepEqual(calls.at(-1), { cursor: id, filter: "HAS_END_DATE" });
  await f.c.loadMore(f.view());
  await f.c.loadMore(page);
  await f.c.selectFilter(f.view(), "HAS_END_DATE");
  await f.c.openDetail(f.view(), "foreign");
  f.c.closeDetail(page);
  assert.equal(calls.length, 3);
  assert.ok(notices > 0);
  stop();
  const count = notices;
  f.unmount();
  await f.c.refresh();
  await f.c.save(f.view());
  assert.equal(f.c.canSave(f.view()), false);
  assert.equal(notices, count);
  assert.equal(f.c.getSnapshot(), server);
});

test("asynchronous admission failure retires the visit and a fresh refresh can recover", async t => {
  const f = await fixture(t);
  f.suspend();
  let failed = false;
  const stop = f.c.subscribe(() => {
    if (!failed && f.view().busy) {
      failed = true;
      throw new Error("synthetic admission notification failure");
    }
  });
  t.after(stop);
  await f.resume();
  assert.equal(failed, true);
  assert.equal(f.view().ready, false);
  assert.equal(f.view().busy, false);
  assert.deepEqual(f.view().items, []);
  assert.equal(f.view().recovery, null);
  assert.notEqual(f.view().directoryError, "");
  stop();
  await f.c.refresh();
  assert.equal(f.view().ready, true);
  assert.equal(f.view().busy, false);
  assert.deepEqual(f.view().items, [employee]);
});

test("a rejected old admission cannot retire a reentrant replacement visit", async t => {
  const f = await fixture(t);
  f.suspend();
  let failed = false;
  let replacement;
  const stop = f.c.subscribe(() => {
    if (!failed && f.view().busy) {
      failed = true;
      f.suspend();
      replacement = f.resume();
      throw new Error("synthetic retired admission failure");
    }
  });
  t.after(stop);
  await f.resume();
  await replacement;
  assert.equal(failed, true);
  assert.equal(f.view().ready, true);
  assert.equal(f.view().busy, false);
  assert.deepEqual(f.view().items, [employee]);
  assert.ok(f.view().recovery);
  assert.equal(f.view().directoryError, "");
});

test("refresh cancels stale reads; a new denial cannot be overwritten by an older page", async t => {
  const delayed = Promise.withResolvers();
  const entered = Promise.withResolvers();
  let calls = 0;
  let oldSignal;
  const f = await fixture(t, { readEmployees: async (_actor, _store, signal) => {
    calls++;
    if (calls === 1) return { items: [employee], nextCursor: null };
    if (calls === 2) { oldSignal = signal; entered.resolve(); return delayed.promise; }
    throw new DshPublicError(403, "EMPLOYEE_SCOPE_FORBIDDEN");
  } });
  f.edit();
  const pending = f.c.refresh();
  await entered.promise;
  await f.c.refresh();
  assert.equal(oldSignal.aborted, true);
  assert.equal(f.view().ready, false);
  assert.equal(f.view().recovery, null);
  assert.equal(f.view().draft.displayName, "");
  assert.notEqual(f.view().directoryError, "");
  delayed.resolve({ items: [employee], nextCursor: null });
  await pending;
  assert.deepEqual(f.view().items, []);
  assert.equal(f.view().busy, false);
});

test("detail denial removes private directory and registration actions", async t => {
  const f = await fixture(t, { readEmployeeDetail: async () => { throw new DshPublicError(403, "EMPLOYEE_SCOPE_FORBIDDEN"); } });
  f.edit();
  await f.c.openDetail(f.view(), id);
  assert.equal(f.view().ready, false);
  assert.equal(f.view().detail, null);
  assert.deepEqual(f.view().items, []);
  assert.equal(f.view().recovery, null);
  assert.equal(f.view().draft.displayName, "");
});

test("restore failure cannot admit a fresh registration", async t => {
  const f = await fixture(t, { recoveryPort: {
    read: async () => { throw Error("storage unavailable"); },
    write: async () => assert.fail("must not write"),
    lock: (key, action, signal) => withNativeRecoveryLock("android", key, signal, action),
    digest: async value => createHash("sha256").update(value).digest("hex"), randomUUID,
  } });
  assert.equal(f.view().ready, true);
  assert.equal(f.view().recovery, null);
  assert.notEqual(f.view().message, "");
  f.edit();
  await f.c.save(f.view());
  assert.equal(f.calls.length, 1);
});

test("restored pending data requires the original payload; external generation changes fail closed", async t => {
  const writes = [];
  const f = await fixture(t, { saveEmployee: async (_actor, _store, input) => {
    writes.push(input);
    throw new DshPublicError(503, "OPERATION_RESULT_UNKNOWN");
  } });
  assert.equal(f.c.canSave(f.view()), false);
  f.edit();
  await f.c.save(f.view());
  f.unmount();
  const cleanup = f.bind();
  t.after(cleanup);
  await turn();
  const key = f.view().recovery.key;
  const original = f.stored.get(key);
  f.edit();
  f.c.edit(f.view(), "displayName", "different");
  await f.c.save(f.view());
  assert.equal(f.view().outcome, "invalid");
  assert.equal(f.stored.get(key), original);
  assert.equal(writes.length, 1);
  f.c.edit(f.view(), "displayName", draft.displayName);
  f.stored.set(key, JSON.stringify({ ...JSON.parse(original), settled: true }));
  await f.c.save(f.view());
  assert.equal(f.view().recovery, null);
  assert.equal(writes.length, 1);
});

test("conflict retains the pending operation and blocks future registration", async t => {
  const f = await fixture(t, { saveEmployee: async () => { throw new DshPublicError(409, "EMPLOYEE_OPERATION_REUSED"); } });
  f.edit();
  await f.c.save(f.view());
  assert.equal(f.view().outcome, "conflict");
  assert.equal(f.view().recovery, null);
  assert.equal(f.view().ready, false);
  assert.equal(JSON.parse([...f.stored.values()][0]).settled, undefined);
  await f.c.refresh();
  assert.equal(f.view().ready, true);
  assert.equal(f.c.canSave(f.view()), false);
});

test("definite rejection with unavailable settlement cannot admit another operation", async t => {
  const stored = new Map();
  const f = await fixture(t, {
    recoveryPort: {
      read: async key => stored.get(key) ?? null,
      write: async (key, value) => { if (JSON.parse(value).settled) throw Error("settlement failure"); stored.set(key, value); },
      lock: (key, action, signal) => withNativeRecoveryLock("android", key, signal, action),
      digest: async value => createHash("sha256").update(value).digest("hex"), randomUUID,
    },
    saveEmployee: async () => { throw new DshPublicError(400, "EMPLOYEE_REGISTRATION_INVALID"); },
  });
  f.edit();
  await f.c.save(f.view());
  assert.equal(f.view().outcome, "invalid");
  assert.equal(f.view().recovery, null);
  assert.equal(f.c.canSave(f.view()), false);
  assert.equal(JSON.parse([...stored.values()][0]).settled, undefined);
});

test("a late receipt cannot update a new mounted directory, but original metadata settles", async t => {
  const receipt = Promise.withResolvers();
  const started = Promise.withResolvers();
  const f = await fixture(t, { saveEmployee: async () => { started.resolve(); return receipt.promise; } });
  f.edit();
  const saving = f.c.save(f.view());
  await started.promise;
  f.unmount();
  const cleanup = f.bind();
  t.after(cleanup);
  await turn();
  const newView = f.view();
  receipt.resolve(id);
  await saving;
  assert.equal(f.view(), newView);
  assert.equal(f.view().outcome, null);
  assert.equal(JSON.parse([...f.stored.values()][0]).settled, true);
});

test("backgrounding withdraws private employee data and resumes with a fresh owner read", async t => {
  const f = await fixture(t);
  await f.c.selectFilter(f.view(), "NO_END_DATE");
  await f.c.openDetail(f.view(), id);
  f.edit();
  const stale = f.view();
  f.suspend();
  assert.equal(f.view().foreground,false);
  assert.equal(f.view().ready,false);
  assert.deepEqual(f.view().items,[]);
  assert.equal(f.view().detail,null);
  assert.equal(f.view().draft.displayName,"");
  assert.equal(f.view().recovery,null);
  assert.equal(f.c.canSave(stale),false);
  await f.c.save(stale);
  const count=f.calls.length;
  await f.c.refresh();
  assert.equal(f.calls.length,count);
  await f.resume();
  assert.equal(f.view().foreground,true);
  assert.equal(f.view().ready,true);
  assert.equal(f.view().endState,"NO_END_DATE");
  assert.deepEqual(f.calls.at(-1),{cursor:undefined,filter:"NO_END_DATE"});
  assert.ok(f.view().recovery);
  assert.equal(f.view().detail,null);
  assert.equal(f.view().draft.displayName,"");
});

test("an older page cannot disclose records after background and a denied resume", async t => {
  const entered=Promise.withResolvers(), delayed=Promise.withResolvers();
  let count=0, oldSignal;
  const f=await fixture(t,{readEmployees:async(_a,_s,signal)=>{
    count++;
    if(count===1)return {items:[employee],nextCursor:null};
    if(count===2){oldSignal=signal;entered.resolve();return delayed.promise;}
    throw new DshPublicError(403,"EMPLOYEE_SCOPE_FORBIDDEN");
  }});
  const pending=f.c.refresh();
  await entered.promise;
  f.suspend();
  assert.equal(oldSignal.aborted,true);
  await f.resume();
  assert.equal(f.view().ready,false);
  assert.equal(f.view().recovery,null);
  delayed.resolve({items:[employee],nextCursor:null});
  await pending;
  assert.deepEqual(f.view().items,[]);
  assert.equal(f.view().busy,false);
});

test("backgrounding a dispatched registration preserves opaque recovery and cannot reveal a late receipt", async t => {
  const started=Promise.withResolvers(), receipt=Promise.withResolvers();
  let signal;
  const f=await fixture(t,{saveEmployee:async(_a,_s,_i,s)=>{signal=s;started.resolve();return receipt.promise;}});
  f.edit();
  const saving=f.c.save(f.view());
  await started.promise;
  const before=[...f.stored.values()][0];
  f.suspend();
  assert.equal(signal.aborted,true);
  assert.equal(f.view().foreground,false);
  assert.equal(f.view().draft.displayName,"");
  assert.equal(f.view().recovery,null);
  assert.equal(JSON.parse(before).settled,undefined);
  receipt.resolve(id);
  await saving;
  assert.equal(f.view().outcome,null);
  assert.deepEqual(f.view().items,[]);
  assert.equal(JSON.parse([...f.stored.values()][0]).settled,true);
  await f.resume();
  assert.equal(f.view().ready,true);
  assert.ok(f.view().recovery);
  assert.equal(f.view().draft.displayName,"");
});

test("mounting while inactive performs no private read before foreground admission", async t => {
  const f=await fixture(t);
  f.unmount();
  const count=f.calls.length;
  const cleanup=f.bind(false);
  t.after(cleanup);
  await turn();
  assert.equal(f.view().foreground,false);
  assert.equal(f.calls.length,count);
  assert.throws(()=>f.c.bindWorkspace(f.source),/already mounted/);
  await f.resume();
  assert.equal(f.calls.length,count+1);
  assert.equal(f.view().ready,true);
  await f.resume();
  assert.equal(f.calls.length,count+1);
});


test("profile correction retains exact versioned input on unknown result and refreshes on confirmation", async t => {
  const writes = [];
  const f = await fixture(t, { correctEmployeeProfile: async (_actor, _store, employeeId, input) => {
    writes.push({ employeeId, input });
    if (writes.length === 1) throw new DshPublicError(503, "OPERATION_RESULT_UNKNOWN");
  } });
  await f.c.openDetail(f.view(), id);
  f.c.editProfile(f.view(), "jobTitle", "Supervisor");
  f.c.editProfile(f.view(), "reason", "Correct title");
  assert.equal(f.c.canCorrectProfile(f.view()), true);
  await f.c.correctProfile(f.view());
  assert.equal(f.view().profileOutcome, "unknown");
  f.c.editProfile(f.view(), "jobTitle", "Another title");
  await f.c.correctProfile(f.view());
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[0], writes[1]);
  assert.equal(writes[0].input.expectedVersion, 1);
  assert.equal(writes[0].input.profile.jobTitle, "Supervisor");
  assert.equal(f.view().detail, null);
  assert.equal(f.view().ready, true);
  assert.equal(f.view().profileOutcome, "confirmed");
});

test("profile history and correction are retired together on foreground loss", async t => {
  let release, reads = 0;
  const f = await fixture(t, { readEmployeeHistory: async () => ++reads === 1 ? { items: [], nextBeforeVersion: null } : new Promise(resolve => { release = resolve; }) });
  await f.c.openDetail(f.view(), id);
  const pending = f.c.loadProfileHistory(f.view());
  await turn();
  f.suspend();
  release({ items: [], nextBeforeVersion: null });
  await pending;
  assert.equal(f.view().detail, null);
  assert.equal(f.view().profileDraft, null);
  assert.equal(f.view().profileHistory, null);
  assert.equal(f.view().foreground, false);
});


test("profile reads require current row and latest immutable event to agree before exposing correction", async t => {
  const f = await fixture(t, { readEmployeeDetail: async () => ({ ...detail, employee: { ...employee, version: 2 } }) });
  await f.c.openDetail(f.view(), id);
  assert.equal(f.view().ready, false);
  assert.equal(f.view().detail, null);
  assert.equal(f.view().profileDraft, null);
});

test("fresh immutable history reconciles a lost profile receipt without another write", async t => {
  const before = { displayName: draft.displayName, department: draft.department, jobTitle: draft.jobTitle };
  let writes = 0, reads = 0;
  const event = { employeeId: id, version: 2, changedByActorId: actor, recordedAt: detail.audit.recordedAt,
    reason: "Correct title", before, after: { ...before, jobTitle: "Supervisor" } };
  const f = await fixture(t, {
    correctEmployeeProfile: async () => { writes++; throw new DshPublicError(503, "OPERATION_RESULT_UNKNOWN"); },
    readEmployeeHistory: async () => ({ items: ++reads === 1 ? [] : [event], nextBeforeVersion: null }),
  });
  await f.c.openDetail(f.view(), id);
  f.c.editProfile(f.view(), "jobTitle", "Supervisor");
  f.c.editProfile(f.view(), "reason", "Correct title");
  await f.c.correctProfile(f.view());
  assert.equal(f.view().profileOutcome, "unknown");
  await f.c.loadProfileHistory(f.view());
  assert.equal(writes, 1);
  assert.equal(f.view().profileOutcome, "confirmed");
  assert.equal(f.view().detail, null);
  assert.equal(f.view().ready, true);
});


test("late correction confirmation cannot expose an employee after foreground loss", async t => {
  let release;
  const f = await fixture(t, { correctEmployeeProfile: async () => new Promise(resolve => { release = resolve; }) });
  await f.c.openDetail(f.view(), id);
  f.c.editProfile(f.view(), "jobTitle", "Supervisor");
  f.c.editProfile(f.view(), "reason", "Correction");
  const pending = f.c.correctProfile(f.view());
  await turn();
  f.suspend();
  release();
  await pending;
  assert.equal(f.view().foreground, false);
  assert.equal(f.view().detail, null);
  assert.equal(f.view().profileDraft, null);
  assert.equal(f.view().profileOutcome, null);
  assert.equal(f.view().profileHistory, null);
});

test("parent workspace admission alone controls directory reads, cancellation and current Store scope", async t => {
  const f = await fixture(t);
  f.unmount();
  const calls = [];
  const reads = [];
  const c = controller({ ...f.options,
    readEmployees: (_actor, _store, signal) => new Promise(resolve => { calls.push(signal); reads.push(resolve); }),
  });
  const session = { actorId: actor, role: "merchant", sessionExpiresAt: new Date(Date.now() + 120_000).toISOString() };
  const admitted = { foreground: true, enabled: true, busy: false, session,
    standing: { session, value: { actorId: actor, stores: [{ id: "store-a" }] } } };
  let view = { ...admitted, busy: true };
  const listeners = new Set();
  const source = { getSnapshot: () => view, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); } };
  const publish = next => { view = next; for (const fn of listeners) fn(); };
  const cleanup = c.bindWorkspace(source);
  t.after(cleanup);
  assert.equal(calls.length, 0);
  publish(admitted);
  assert.equal(calls.length, 1);
  publish({ ...admitted, foreground: false });
  assert.equal(calls[0].aborted, true);
  reads[0]({ items: [employee], nextCursor: null });
  await turn();
  assert.equal(c.getSnapshot().foreground, false);
  assert.deepEqual(c.getSnapshot().items, []);
  publish({ ...admitted, standing: { session, value: { actorId: actor, stores: [{ id: "store-b" }] } } });
  assert.equal(calls.length, 1);
  publish({ ...admitted, session: { ...session, actorId: "foreign" } });
  assert.equal(calls.length, 1);
  publish(admitted);
  assert.equal(calls.length, 2);
  reads[1]({ items: [employee], nextCursor: null });
  await turn();
  assert.deepEqual(c.getSnapshot().items, [employee]);
  cleanup();
  assert.equal(listeners.size, 0);
  publish(admitted);
  assert.equal(calls.length, 2);
});

test("retirement during controller publication cannot dispatch stale employee reads or profile corrections", async t => {
  let corrections = 0;
  const f = await fixture(t, { correctEmployeeProfile: async () => { corrections++; } });
  await f.c.openDetail(f.view(), id);
  f.c.editProfile(f.view(), "displayName", "Updated synthetic employee");
  f.c.editProfile(f.view(), "reason", "Approved correction");
  assert.equal(f.c.canCorrectProfile(f.view()), true);
  const unsub = f.c.subscribe(() => { if (f.view().busy) f.suspend(); });
  t.after(unsub);
  await f.c.correctProfile(f.view());
  assert.equal(corrections, 0);
  assert.equal(f.view().foreground, false);
  await f.resume();
  assert.equal(f.calls.length, 1);
  assert.equal(f.view().foreground, false);
});

test("same-session replacement visit cannot retain or publish prior employee data", async t => {
  const f=await fixture(t);
  f.unmount();
  const calls=[];
  const c=controller({...f.options,readEmployees:(_actor,_store,signal)=>new Promise(resolve=>calls.push({signal,resolve}))});
  const session={actorId:actor,role:"merchant",sessionExpiresAt:new Date(Date.now()+120000).toISOString()};
  const first={foreground:true,enabled:true,busy:false,visit:{},session,standing:{session,value:{actorId:actor,stores:[{id:"store-a"}]}}};
  let parent=first;
  const listeners=new Set();
  const stop=c.bindWorkspace({getSnapshot:()=>parent,subscribe(fn){listeners.add(fn);return()=>listeners.delete(fn);}});
  t.after(stop);
  calls[0].resolve({items:[employee],nextCursor:null});
  await turn();
  assert.deepEqual(c.getSnapshot().items,[employee]);
  parent={...first,visit:{}};
  assert.deepEqual(c.getSnapshot().items,[]);
  for(const fn of [...listeners])fn();
  assert.equal(calls.length,2);
  parent={...first,visit:{}};
  for(const fn of [...listeners])fn();
  assert.equal(calls[1].signal.aborted,true);
  assert.equal(calls.length,3);
  calls[1].resolve({items:[employee],nextCursor:null});
  calls[2].resolve({items:[],nextCursor:null});
  await turn();
  assert.deepEqual(c.getSnapshot().items,[]);
});

test("employee controller exposes no permissive standalone mounting or resume authority", async t => {
  const f=await fixture(t);
  assert.equal("mount" in f.c,false);
  assert.equal("resume" in f.c,false);
  assert.equal("suspend" in f.c,false);
  assert.equal(typeof f.c.bindWorkspace,"function");
});

test("reentrant re-admission during old employee read cancellation preserves only the fresh visit", async t => {
  const f = await fixture(t);
  f.unmount();
  const calls = [];
  const c = controller({ ...f.options,
    readEmployees: (_actor, _store, signal) => new Promise(resolve => calls.push({ signal, resolve })),
  });
  const session = { actorId: actor, role: "merchant", sessionExpiresAt: new Date(Date.now()+120000).toISOString() };
  const admitted = { foreground: true, enabled: true, busy: false, visit: {}, session,
    standing: { session, value: { actorId: actor, stores: [{ id: "store-a" }] } } };
  let parent = admitted;
  const listeners = new Set();
  const source = { getSnapshot: () => parent, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); } };
  const publish = next => { parent = next; for (const fn of [...listeners]) fn(); };
  const stop = c.bindWorkspace(source);
  t.after(stop);
  calls[0].signal.addEventListener("abort", () => publish({ ...admitted, visit: {} }), { once: true });
  publish({ ...admitted, foreground: false });
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(calls.length, 2);
  assert.equal(c.getSnapshot().foreground, true);
  calls[0].resolve({ items: [employee], nextCursor: null });
  calls[1].resolve({ items: [], nextCursor: null });
  await turn();
  assert.equal(c.getSnapshot().ready, true);
  assert.deepEqual(c.getSnapshot().items, []);
});


test("employee refresh reserves its replacement before abort callbacks may reenter", async t => {
  const f = await fixture(t); f.unmount();
  const reads = [];
  const c = controller({ ...f.options,
    readEmployees: (_actor, _store, signal) => new Promise(resolve => reads.push({ signal, resolve })),
  });
  const session = { actorId: actor, role: "merchant", sessionExpiresAt: new Date(Date.now() + 120000).toISOString() };
  const parent = { foreground: true, enabled: true, busy: false, visit: {}, session,
    standing: { session, value: { actorId: actor, stores: [{ id: "store-a" }] } } };
  const stop = c.bindWorkspace({ getSnapshot: () => parent, subscribe: () => () => {} });
  t.after(stop);
  let inner;
  reads[0].signal.addEventListener("abort", () => { inner = c.refresh(); }, { once: true });
  const outer = c.refresh();
  assert.equal(reads.length, 2);
  assert.equal(reads[0].signal.aborted, true);
  assert.equal(reads[1].signal.aborted, false);
  reads[0].resolve({ items: [employee], nextCursor: null });
  reads[1].resolve({ items: [], nextCursor: null });
  await Promise.all([inner, outer]);
  assert.deepEqual(c.getSnapshot().items, []);
  assert.equal(c.getSnapshot().busy, false);
});


test("private employee directory expires at its owner receipt rather than the parent session", async t => {
  const start = Date.parse("2026-12-07T00:00:00Z");
  let elapsed = 0;
  t.mock.method(Date, "now", () => start + elapsed);
  t.mock.method(performance, "now", () => 100 + elapsed);
  const page = { items: [employee], nextCursor: null };
  const f = await fixture(t, { readEmployees: async () => ({ ...page, value: page, expiresAt: start + 1000 }) });
  assert.equal(f.view().ready, true);
  const prior = f.view();
  elapsed = 1001;
  assert.equal(f.view().ready, false);
  assert.deepEqual(f.view().items, []);
  assert.equal(f.c.canSave(prior), false);
});


test("employee read receipt rejects missing, non-finite, fractional and expired bounds", async t => {
  for (const bound of [undefined, NaN, Infinity, 1000.5, 0]) {
    await t.test(String(bound), async t => {
      const f = await fixture(t, { readEmployees: async () => ({ value: { items: [employee], nextCursor: null }, expiresAt: bound }) });
      assert.equal(f.view().ready, false);
      assert.deepEqual(f.view().items, []);
      assert.equal(f.view().recovery, null);
      assert.notEqual(f.view().directoryError, "");
    });
  }
});

test("employee paging and profile composition never extend the oldest retained receipt", async t => {
  for (const kind of ["page", "detail", "history"]) {
    await t.test(kind, async t => {
      const start = Date.parse("2026-12-07T00:00:00Z");
      let elapsed = 0;
      t.mock.method(Date, "now", () => start + elapsed);
      t.mock.method(performance, "now", () => 100 + elapsed);
      const secondId = "00000000-0000-4000-8000-000000000002";
      let historyCalls = 0;
      const f = await fixture(t, {
        readEmployees: async (_a, _s, _signal, cursor) => ({
          value: cursor ? { items: [{ ...employee, id: secondId }], nextCursor: null } : { items: [employee], nextCursor: id },
          expiresAt: kind === "page" && !cursor ? start + 1000 : start + 10000,
        }),
        readEmployeeDetail: async () => ({ value: detail, expiresAt: start + (kind === "detail" ? 1000 : 10000) }),
        readEmployeeHistory: async () => ({ value: { items: [], nextBeforeVersion: null }, expiresAt: start + (kind === "history" && ++historyCalls === 2 ? 1000 : 10000) }),
      });
      if (kind === "page") {
        await f.c.loadMore(f.view());
        assert.equal(f.view().items.length, 2);
      } else {
        await f.c.openDetail(f.view(), id);
        assert.deepEqual(f.view().detail, detail);
        if (kind === "history") await f.c.loadProfileHistory(f.view());
      }
      const prior = f.view();
      elapsed = 1001;
      assert.equal(f.view().ready, false);
      assert.deepEqual(f.view().items, []);
      assert.equal(f.view().detail, null);
      assert.equal(f.view().profileHistory, null);
      assert.equal(f.c.canCorrectProfile(prior), false);
    });
  }
});

test("expiry notifies and conceals a dispatched registration but its durable receipt can settle", async t => {
  const start = Date.parse("2026-12-07T00:00:00Z");
  let elapsed = 0;
  t.mock.method(Date, "now", () => start + elapsed);
  t.mock.method(performance, "now", () => 100 + elapsed);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const started = Promise.withResolvers(), receipt = Promise.withResolvers();
  let readCount = 0, signal;
  const f = await fixture(t, {
    readEmployees: async () => ({ value: { items: [employee], nextCursor: null }, expiresAt: start + (++readCount === 1 ? 1000 : 10000) }),
    saveEmployee: async (_a, _s, _i, currentSignal) => { signal = currentSignal; started.resolve(); return receipt.promise; },
  });
  f.edit();
  const saving = f.c.save(f.view());
  await started.promise;
  let notified = 0;
  const stop = f.c.subscribe(() => notified++);
  t.after(stop);
  elapsed = 1001;
  t.mock.timers.tick(1001);
  assert.ok(notified > 0);
  assert.equal(signal.aborted, true);
  assert.equal(f.view().foreground, true);
  assert.equal(f.view().ready, false);
  assert.equal(f.view().draft.displayName, "");
  assert.equal(f.view().recovery, null);
  receipt.resolve(id);
  await saving;
  assert.equal(JSON.parse([...f.stored.values()][0]).settled, true);
  assert.equal(f.view().outcome, null);
  await f.c.refresh();
  assert.equal(f.view().ready, true);
  assert.equal(readCount, 2);
});
