import assert from "node:assert/strict";
import { test } from "node:test";
import { withBrowserRecoveryLock, withNativeRecoveryLock } from "./index.ts";

test("one native namespace queues cancelled work without releasing an active durable effect", async () => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const aborted = new AbortController(), order = [];
  const first = withNativeRecoveryLock("android", "shared", undefined, async () => {
    order.push("first"); entered.resolve(); await release.promise; order.push("settled");
  });
  await entered.promise;
  const second = withNativeRecoveryLock("android", "shared", aborted.signal, async () => assert.fail("cancelled work ran"));
  const rejection = assert.rejects(second, { name: "AbortError" });
  aborted.abort();
  const third = withNativeRecoveryLock("android", "shared", undefined, async () => { order.push("third"); });
  await withNativeRecoveryLock("android", "other", undefined, async () => { order.push("other"); });
  assert.deepEqual(order, ["first", "other"]);
  release.resolve();
  await Promise.all([first, rejection, third]);
  assert.deepEqual(order, ["first", "other", "settled", "third"]);
});

test("browser exclusion rejects missing native Web Locks and never dispatches", async t => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: {} });
  t.after(() => { if (descriptor) Object.defineProperty(globalThis, "navigator", descriptor); else delete globalThis.navigator; });
  await assert.rejects(withBrowserRecoveryLock("fixture", undefined, async () => assert.fail("dispatched without native lock")), /MUTATION_RECOVERY_LOCK_UNAVAILABLE/);
});

test("browser passes the caller signal and rejects cancellation at actual acquisition", async t => {
  const controller = new AbortController();
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: { request(key, options, action) {
    assert.equal(key, "fixture"); assert.equal(options.signal, controller.signal);
    controller.abort(); return action();
  } } } });
  t.after(() => { if (descriptor) Object.defineProperty(globalThis, "navigator", descriptor); else delete globalThis.navigator; });
  await assert.rejects(withBrowserRecoveryLock("fixture", controller.signal, async () => assert.fail("cancelled work ran")), { name: "AbortError" });
});
