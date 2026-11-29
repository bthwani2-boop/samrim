import assert from "node:assert/strict";
import { test } from "node:test";
import { withMutationRecoveryLock } from "./recovery-lock.ts";

const deferred = () => Promise.withResolvers();

test("same native recovery key excludes concurrent actions, including a queued action after rejection", async () => {
  const entered = deferred();
  const release = deferred();
  const failure = new Error("synthetic recovery rejection");
  const events = [];
  const first = withMutationRecoveryLock("android", "registration:synthetic", async () => {
    events.push("first");
    entered.resolve();
    await release.promise;
    throw failure;
  });
  const rejected = assert.rejects(first, error => error === failure);
  await entered.promise;
  const second = withMutationRecoveryLock("android", "registration:synthetic", async () => {
    events.push("second");
    return 2;
  });
  try {
    await Promise.resolve();
    assert.deepEqual(events, ["first"]);
  } finally {
    release.resolve();
  }
  await rejected;
  assert.equal(await second, 2);
  assert.deepEqual(events, ["first", "second"]);
  assert.equal(await withMutationRecoveryLock("android", "registration:synthetic", async () => 3), 3);
});

test("unrelated native recovery keys do not block one another", async () => {
  const entered = deferred();
  const release = deferred();
  const first = withMutationRecoveryLock("android", "catalog:synthetic-a", async () => {
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  try {
    assert.equal(await withMutationRecoveryLock("android", "catalog:synthetic-b", async () => "independent"), "independent");
  } finally {
    release.resolve();
    await first;
  }
});

test("Web recovery refuses execution without the browser lock API", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { navigator: {} } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  });
  let ran = false;
  await assert.rejects(withMutationRecoveryLock("web", "web:synthetic", async () => { ran = true; }), /MUTATION_RECOVERY_LOCK_UNAVAILABLE/);
  assert.equal(ran, false);
});

test("Web dispatch delegates to the supplied real LockManager, not the native local queue", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  const locks = navigator.locks;
  assert.equal(typeof locks.request, "function");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { navigator: { locks } } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  });
  const entered = deferred();
  const release = deferred();
  const key = "web:synthetic-exclusion";
  const held = locks.request(key, async () => {
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  let ran = false;
  const queued = withMutationRecoveryLock("web", key, async () => { ran = true; return "released"; });
  try {
    const state = await locks.query();
    assert.equal(state.held.some(lock => lock.name === key), true);
    assert.equal(state.pending.some(lock => lock.name === key), true);
    assert.equal(ran, false);
  } finally {
    release.resolve();
    await held;
    await queued;
  }
  assert.equal(await queued, "released");
});
