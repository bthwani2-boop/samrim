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

test("all Merchant mutation recovery consumers use the single platform storage owner", async () => {
  const { readFile } = await import("node:fs/promises");
  const paths = [
    "../stores/store-profile.tsx", "../stores/store-availability.tsx",
    "../employees/employees-screen.tsx", "../finance/commercial-agreement-decision.ts",
    "../catalog/merchant-catalog-draft-form.tsx", "../catalog/catalog-import-run.tsx",
    "../onboarding/merchant-store-registration.tsx",
  ];
  for (const path of paths) {
    const source = await readFile(new URL(path, import.meta.url), "utf8");
    assert.match(source, /from ["']\.\.\/mutation-recovery\/recovery-storage["']/,
      path + " must consume the canonical platform storage");
    assert.doesNotMatch(source, /expo-secure-store|localStorage|digestStringAsync|withMutationRecoveryLock/,
      path + " must not own competing persistence or locking");
  }
});

test("browser recovery retains exact stored bytes and SHA-256/UUID compatibility; denied storage never falls back", async t => {
  const { mutationRecoveryStorage: storage } = await import("./recovery-storage.web.ts");
  const { createHash } = await import("node:crypto");
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  const rows = new Map();
  const locks = navigator.locks;
  const raw = JSON.stringify({ operationId: "6408a285-10ac-4657-be4f-000000000001", fingerprint: "a".repeat(64) });
  const key = "bthwani.merchant.store-profile-attempt.v1.synthetic";
  let denied = false;
  const check = () => { if (denied) throw new Error("storage denied"); };
  Object.defineProperty(globalThis, "window", { configurable: true, value: { navigator: { locks }, localStorage: {
    getItem: k => { check(); return rows.get(k) ?? null; },
    setItem: (k, v) => { check(); rows.set(k, v); },
    removeItem: k => { check(); rows.delete(k); },
  } } });
  t.after(() => { if (previous) Object.defineProperty(globalThis, "window", previous); else Reflect.deleteProperty(globalThis, "window"); });
  rows.set(key, raw);
  assert.equal(await storage.read(key), raw);
  await storage.lock(key, async () => {
    assert.equal(await storage.read(key), raw);
    await storage.write(key, raw);
  });
  assert.equal(rows.get(key), raw);
  assert.equal(await storage.read(key + ".other"), null);
  for (const text of ["", "المنتج", JSON.stringify(["merchant-a", "store-a", "٢٠"])]) {
    assert.equal(await storage.digest(text), createHash("sha256").update(text, "utf8").digest("hex"));
  }
  assert.match(storage.randomUUID(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  denied = true;
  await assert.rejects(storage.read(key), /storage denied/);
  await assert.rejects(storage.write(key, "other"), /storage denied/);
  await assert.rejects(storage.remove(key), /storage denied/);
  assert.equal(rows.get(key), raw);
  denied = false;
  await storage.remove(key);
  assert.equal(await storage.read(key), null);
});
