import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { mobileRecoveryStorage as storage } from "./recovery-storage.web.ts";

test("mobile browser recovery uses the original storage, crypto and exclusive lock", async t => {
  const records = new Map();
  const priorWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const priorNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const calls = [];
  Object.defineProperty(globalThis, "window", { configurable: true, value: {
    localStorage: {
      getItem: key => records.get(key) ?? null,
      setItem: (key, value) => records.set(key, value),
      removeItem: key => records.delete(key),
    },
  } });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: {
    locks: { request: async (key, options, action) => {
      calls.push([key, options.signal]);
      options.signal?.throwIfAborted();
      return action();
    } },
  } });
  t.after(() => {
    if (priorWindow) Object.defineProperty(globalThis, "window", priorWindow);
    else Reflect.deleteProperty(globalThis, "window");
    if (priorNavigator) Object.defineProperty(globalThis, "navigator", priorNavigator);
    else Reflect.deleteProperty(globalThis, "navigator");
  });
  const key = "fixture.recovery";
  const signal = new AbortController();
  const value = "synthetic command";
  assert.equal(await storage.digest(value), createHash("sha256").update(value).digest("hex"));
  assert.match(storage.randomUUID(), /^[a-f0-9-]{36}$/);
  assert.equal(await storage.read(key), null);
  await storage.lock(key, async () => {
    await storage.write(key, value);
    assert.equal(await storage.read(key), value);
  }, signal.signal);
  assert.deepEqual(calls, [[key, signal.signal]]);
  await storage.remove(key);
  assert.equal(await storage.read(key), null);
  await storage.write(key, value);
  await storage.write(key, null);
  assert.equal(await storage.read(key), null);
  signal.abort();
  await assert.rejects(storage.lock(key, async () => assert.fail("cancelled writer admitted"), signal.signal));
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: {} });
  await assert.rejects(storage.lock(key, async () => assert.fail("fallback writer admitted")), /MUTATION_RECOVERY_LOCK_UNAVAILABLE/);
});
