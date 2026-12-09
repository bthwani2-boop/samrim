import assert from "node:assert/strict";
import test from "node:test";
import { resolveTheme } from "@bthwani/design-system/theme";
import { createMobileAppearanceController } from "./appearance-controller.ts";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const noStorage = { getItem: async () => null, setItem: async () => {} };

function fixture({ nativeSetter = true } = {}) {
  let scheme = "light";
  const applied = [];
  const subscriptions = new Set();
  const appearance = {
    getColorScheme: () => scheme,
    addChangeListener(callback) {
      subscriptions.add(callback);
      return { remove: () => subscriptions.delete(callback) };
    },
    ...(nativeSetter ? { setColorScheme: value => applied.push(value) } : {}),
  };
  return {
    create: options => createMobileAppearanceController({ ...options, appearance }),
    applied,
    subscriptions,
    setSystemTheme(value) {
      scheme = value;
      for (const callback of subscriptions) callback({ colorScheme: value });
    },
  };
}

function harness(storage = noStorage, options = {}) {
  const env = fixture(options);
  const controller = env.create({ key: "test.theme", storage });
  const unmount = controller.mount();
  return { ...env, controller, unmount };
}

test("restoration reads the original key and initializes the selected theme", async () => {
  const reads = [];
  const { controller, applied, unmount } = harness({
    getItem: async (key) => { reads.push(key); return "dark"; },
    setItem: async () => {},
  });
  await controller.restore();
  assert.deepEqual(reads, ["test.theme"]);
  assert.deepEqual(controller.getSnapshot(), {
    preference: "dark", themeName: "dark", theme: resolveTheme("dark"), ready: true, saveState: "idle",
  });
  assert.deepEqual(applied, ["dark"]);
  unmount();
});

test("pending initial restoration cannot overwrite a newer user choice", async () => {
  for (const [choice, previous] of [["dark", "light"], ["system", "dark"]]) {
    const read = deferred();
    let persisted;
    const { controller, unmount } = harness({
      getItem: () => read.promise,
      setItem: async (_, value) => { persisted = value; },
    });
    const restoring = controller.restore();
    await controller.setPreference(choice);
    read.resolve(previous);
    await restoring;
    assert.equal(controller.getSnapshot().preference, choice);
    assert.equal(controller.getSnapshot().ready, true);
    assert.equal(persisted, choice);
    unmount();
  }
});

test("concurrent writes persist in user intent order", async () => {
  const first = deferred();
  const writes = [];
  let persisted;
  const { controller, unmount } = harness({
    getItem: async () => null,
    setItem: async (key, value) => {
      writes.push([key, value]);
      if (value === "light") await first.promise;
      persisted = value;
    },
  });
  const light = controller.setPreference("light");
  const dark = controller.setPreference("dark");
  await Promise.resolve();
  assert.equal(controller.getSnapshot().preference, "dark");
  assert.deepEqual(writes, [["test.theme", "light"]]);
  first.resolve();
  await Promise.all([light, dark]);
  assert.deepEqual(writes, [["test.theme", "light"], ["test.theme", "dark"]]);
  assert.equal(persisted, "dark");
  unmount();
});

test("failed old write does not revert a newer choice", async () => {
  const first = deferred();
  const { controller, unmount } = harness({
    getItem: async () => null,
    setItem: (_, value) => (value === "light" ? first.promise : Promise.resolve()),
  });
  const light = controller.setPreference("light");
  const dark = controller.setPreference("dark");
  const failure = assert.rejects(light, /storage failure/);
  first.reject(new Error("storage failure"));
  await failure;
  await dark;
  assert.equal(controller.getSnapshot().preference, "dark");
  unmount();
});

test("latest failed write restores confirmed preference and supports retry", async () => {
  let rejectDark = true;
  const { controller, applied, unmount } = harness({
    getItem: async () => null,
    setItem: async (_, value) => {
      if (rejectDark && value === "dark") throw new Error("no storage");
    },
  });
  await controller.setPreference("light");
  await assert.rejects(controller.setPreference("dark"), /no storage/);
  assert.equal(controller.getSnapshot().preference, "light");
  assert.equal(controller.getSnapshot().ready, true);
  rejectDark = false;
  await controller.setPreference("dark");
  assert.equal(controller.getSnapshot().preference, "dark");
  assert.deepEqual(applied, ["light", "dark", "light", "dark"]);
  unmount();
});

test("unmounted controller ignores unfinished restore and rejects new writes", async () => {
  const read = deferred();
  const { controller, subscriptions, applied, unmount } = harness({
    getItem: () => read.promise,
    setItem: async () => {},
  });
  const restoring = controller.restore();
  unmount();
  read.resolve("dark");
  await restoring;
  assert.equal(controller.getSnapshot().preference, "system");
  assert.equal(controller.getSnapshot().ready, false);
  assert.equal(subscriptions.size, 0);
  assert.deepEqual(applied, []);
  await assert.rejects(controller.setPreference("dark"), /not mounted/);
  await controller.restore();
  assert.equal(controller.getSnapshot().ready, false);
});

test("system preference follows current scheme while explicit choices remain stable", async () => {
  const { controller, setSystemTheme, unmount } = harness();
  await controller.restore();
  setSystemTheme("dark");
  assert.equal(controller.getSnapshot().themeName, "dark");
  setSystemTheme("light");
  assert.equal(controller.getSnapshot().themeName, "light");
  await controller.setPreference("dark");
  setSystemTheme("light");
  assert.equal(controller.getSnapshot().themeName, "dark");
  await controller.setPreference("system");
  assert.equal(controller.getSnapshot().themeName, "light");
  unmount();
});

for (const outcome of ["success", "failure"]) {
  test(`identical pending preference requests share one durable ${outcome}`, async () => {
    const pending = deferred();
    const writes = [];
    const { controller, unmount } = harness({
      getItem: async () => "light",
      setItem: (_, value) => { writes.push(value); return pending.promise; },
    });
    await controller.restore();
    const first = controller.setPreference("dark");
    let settled = false;
    const second = controller.setPreference("dark");
    const observed = second.then(() => { settled = true; }, () => { settled = true; });
    const results = Promise.allSettled([first, second]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, false);
    if (outcome === "failure") pending.reject(new Error("storage failure"));
    else pending.resolve();
    const saved = await results;
    await observed;
    const status = outcome === "failure" ? "rejected" : "fulfilled";
    assert.deepEqual(saved.map((result) => result.status), [status, status]);
    assert.deepEqual(writes, ["dark"]);
    assert.equal(controller.getSnapshot().preference, outcome === "failure" ? "light" : "dark");
    if (outcome === "success") {
      await controller.setPreference("dark");
      assert.deepEqual(writes, ["dark"]);
    }
    unmount();
  });
}

test("subscribers observe changes; unsubscribe and invalid choice leave state intact", async () => {
  const { controller, applied, unmount } = harness();
  const observed = [];
  const unsubscribe = controller.subscribe(() => {
    const { preference, saveState } = controller.getSnapshot();
    observed.push([preference, saveState]);
  });
  await controller.restore();
  await controller.setPreference("dark");
  unsubscribe();
  await controller.setPreference("light");
  await assert.rejects(controller.setPreference("invalid"), /Invalid theme preference/);
  assert.deepEqual(observed, [["system", "idle"], ["dark", "saving"], ["dark", "idle"]]);
  assert.deepEqual(applied, ["unspecified", "dark", "light"]);
  assert.equal(controller.getSnapshot().preference, "light");
  unmount();
});

test("invalid, absent or unavailable storage initializes system without a second read", async () => {
  for (const getItem of [async () => { throw new Error("unavailable"); }, async () => "invalid", async () => null]) {
    let reads = 0;
    const { controller, applied, unmount } = harness({
      getItem: () => { reads++; return getItem(); },
      setItem: async () => {},
    });
    await controller.restore();
    await controller.restore();
    assert.equal(controller.getSnapshot().preference, "system");
    assert.equal(controller.getSnapshot().ready, true);
    assert.deepEqual(applied, ["unspecified"]);
    assert.equal(reads, 1);
    unmount();
  }
});

test("render-only construction has no subscriptions, storage access or platform writes", () => {
  const { create, subscriptions, applied } = fixture();
  const storage = {
    getItem() { assert.fail("read during construction"); },
    setItem() { assert.fail("write during construction"); },
  };
  const controller = create({ key: "test.theme", storage });
  assert.equal(controller.getSnapshot().ready, false);
  assert.equal(subscriptions.size, 0);
  assert.deepEqual(applied, []);
});

test("replayed restore cannot overwrite a pending or committed user intent", async () => {
  const pending = deferred();
  let reads = 0;
  let stored = "light";
  const { controller, unmount } = harness({
    getItem: async () => { reads++; return stored; },
    setItem: async (_, value) => { await pending.promise; stored = value; },
  });
  await controller.restore();
  const saving = controller.setPreference("dark");
  await controller.restore();
  const during = controller.getSnapshot().preference;
  pending.resolve();
  await saving;
  await controller.restore();
  assert.equal(during, "dark");
  assert.equal(controller.getSnapshot().preference, "dark");
  assert.equal(stored, "dark");
  assert.equal(reads, 1);
  unmount();
});

test("concurrent initial restoration reads storage once", async () => {
  const pending = deferred();
  let reads = 0;
  const { controller, unmount } = harness({
    getItem: () => { reads++; return pending.promise; },
    setItem: async () => {},
  });
  const first = controller.restore();
  const second = controller.restore();
  pending.resolve("dark");
  await Promise.all([first, second]);
  assert.equal(reads, 1);
  assert.equal(controller.getSnapshot().preference, "dark");
  unmount();
});

test("effect cleanup and replay retain one subscription and one initial read", async () => {
  const pending = deferred();
  let reads = 0;
  const { create, subscriptions, applied } = fixture();
  const controller = create({
    key: "test.theme",
    storage: { getItem: () => { reads++; return pending.promise; }, setItem: async () => {} },
  });
  const firstUnmount = controller.mount();
  const staleEvent = [...subscriptions][0];
  const firstRestore = controller.restore();
  assert.throws(() => controller.mount(), /already mounted/);
  firstUnmount();
  assert.equal(subscriptions.size, 0);
  const secondUnmount = controller.mount();
  const secondRestore = controller.restore();
  firstUnmount();
  staleEvent({ colorScheme: "dark" });
  assert.equal(controller.getSnapshot().themeName, "light");
  assert.equal(subscriptions.size, 1);
  pending.resolve("dark");
  await Promise.all([firstRestore, secondRestore]);
  assert.equal(reads, 1);
  assert.deepEqual(applied, ["dark"]);
  assert.equal(controller.getSnapshot().ready, true);
  secondUnmount();
  assert.equal(subscriptions.size, 0);
});

test("completed read during unmount can be applied on remount without another read", async () => {
  const pending = deferred();
  let reads = 0;
  const { controller, unmount, applied } = harness({
    getItem: () => { reads++; return pending.promise; },
    setItem: async () => {},
  });
  const restoring = controller.restore();
  unmount();
  pending.resolve("dark");
  await restoring;
  const cleanup = controller.mount();
  await controller.restore();
  assert.equal(reads, 1);
  assert.equal(controller.getSnapshot().preference, "dark");
  assert.deepEqual(applied, ["dark"]);
  cleanup();
});

test("unmounted failed save rolls back silently and remount reapplies confirmed preference", async () => {
  const pending = deferred();
  const { controller, unmount, applied, subscriptions } = harness({
    getItem: async () => "light",
    setItem: () => pending.promise,
  });
  await controller.restore();
  const saving = controller.setPreference("dark");
  const failure = assert.rejects(saving, /save failed/);
  unmount();
  pending.reject(new Error("save failed"));
  await failure;
  assert.deepEqual(applied, ["light", "dark"]);
  assert.equal(subscriptions.size, 0);
  const cleanup = controller.mount();
  await controller.restore();
  assert.deepEqual(applied, ["light", "dark", "light"]);
  assert.equal(controller.getSnapshot().preference, "light");
  cleanup();
});

test("native appearance setter is optional; storage still owns intent", async () => {
  const { controller, unmount } = harness(noStorage, { nativeSetter: false });
  await controller.restore();
  await controller.setPreference("dark");
  assert.equal(controller.getSnapshot().themeName, "dark");
  unmount();
});

test("independent app keys persist and recover without mutating the other preference", async () => {
  const stored = new Map([["customer.theme", "dark"], ["merchant.theme", "light"]]);
  let failRead = true;
  let failWrite = false;
  const storage = {
    getItem(key) {
      if (failRead) throw new Error("storage denied");
      return stored.get(key) ?? null;
    },
    setItem(key, value) {
      if (failWrite) throw new Error("storage full");
      stored.set(key, value);
    },
  };
  const customer = fixture().create({ key: "customer.theme", storage });
  const merchant = fixture().create({ key: "merchant.theme", storage });
  assert.equal(customer.getSnapshot().ready, false);
  assert.equal(merchant.getSnapshot().ready, false);
  const closeCustomer = customer.mount();
  const closeMerchant = merchant.mount();
  try {
    await customer.restore();
    assert.equal(customer.getSnapshot().preference, "system");
    failRead = false;
    await merchant.restore();
    assert.equal(merchant.getSnapshot().preference, "light");
    await customer.setPreference("light");
    failWrite = true;
    await assert.rejects(customer.setPreference("dark"), /storage full/);
    assert.equal(customer.getSnapshot().preference, "light");
    assert.equal(stored.get("customer.theme"), "light");
    failWrite = false;
    await customer.setPreference("dark");
    assert.equal(stored.get("customer.theme"), "dark");
    assert.equal(stored.get("merchant.theme"), "light");
    assert.equal(merchant.getSnapshot().preference, "light");
  } finally {
    closeCustomer();
    closeMerchant();
  }
});

test("save admission and failure remain visible to a newly mounted preference surface", async () => {
  const pending = deferred();
  const { controller, unmount } = harness({
    getItem: () => "light",
    setItem: () => pending.promise,
  });
  assert.equal(controller.canSelectPreference(), false);
  await controller.restore();
  assert.equal(controller.canSelectPreference(), true);
  assert.equal(controller.getSnapshot().saveState, "idle");
  const saving = controller.setPreference("dark");
  const failure = assert.rejects(saving, /storage failure/);
  assert.equal(controller.getSnapshot().saveState, "saving");
  assert.equal(controller.canSelectPreference(), false);
  unmount();
  const close = controller.mount();
  try {
    assert.equal(controller.getSnapshot().saveState, "saving");
    assert.equal(controller.canSelectPreference(), false);
    pending.reject(new Error("storage failure"));
    await failure;
    assert.equal(controller.getSnapshot().preference, "light");
    assert.equal(controller.getSnapshot().saveState, "failed");
    assert.equal(controller.canSelectPreference(), true);
  } finally { close(); }
});

test("failed pre-restore writes reconcile the actual durable preference before settling", async () => {
  for (const restoringFirst of [false, true]) {
    const read = deferred();
    let reads = 0;
    const stored = "dark";
    const { controller, unmount } = harness({
      getItem() { reads++; return read.promise; },
      setItem() { throw new Error("storage failure"); },
    });
    try {
      const restoring = restoringFirst ? controller.restore() : undefined;
      const first = controller.setPreference("light");
      const second = controller.setPreference("light");
      const observed = [first, second].map(save => save.catch(error => ({
        message: error.message, snapshot: controller.getSnapshot(),
      })));
      await new Promise(resolve => setImmediate(resolve));
      const pending = controller.getSnapshot().saveState;
      read.resolve(stored);
      const results = await Promise.all(observed);
      await restoring;
      await controller.restore();
      assert.equal(controller.getSnapshot().preference, stored);
      assert.equal(controller.getSnapshot().saveState, "failed");
      assert.equal(pending, "saving");
      assert.equal(reads, 1);
      for (const result of results) {
        assert.equal(result.message, "storage failure");
        assert.equal(result.snapshot.preference, stored);
        assert.equal(result.snapshot.saveState, "failed");
      }
    } finally {
      unmount();
    }
  }
});

test("a failed intent awaiting its initial baseline cannot overwrite a newer durable success", async () => {
  const read = deferred();
  let stored = "dark";
  const { controller, unmount } = harness({
    getItem: () => read.promise,
    setItem(_, value) {
      if (value === "light") throw new Error("storage failure");
      stored = value;
    },
  });
  try {
    const restoring = controller.restore();
    const failed = assert.rejects(controller.setPreference("light"), /storage failure/);
    await new Promise(resolve => setImmediate(resolve));
    await controller.setPreference("system");
    read.resolve("dark");
    await Promise.all([failed, restoring]);
    assert.equal(stored, "system");
    assert.equal(controller.getSnapshot().preference, "system");
    assert.equal(controller.getSnapshot().saveState, "idle");
  } finally {
    unmount();
  }
});

test("a temporary read failure never confirms the rendering default", async () => {
  let reads = 0;
  let stored = "dark";
  let available = false;
  let writable = false;
  const { controller, unmount } = harness({
    getItem() {
      reads++;
      if (!available) throw new Error("read unavailable");
      return stored;
    },
    setItem(_, value) {
      if (!writable) throw new Error("write unavailable");
      stored = value;
    },
  });
  try {
    await controller.restore();
    assert.equal(controller.getSnapshot().preference, "system");
    assert.equal(controller.getSnapshot().ready, true);
    await assert.rejects(controller.setPreference("light"), /write unavailable/);
    assert.equal(controller.getSnapshot().preference, "system");
    assert.equal(controller.getSnapshot().saveState, "failed");
    available = true;
    await assert.rejects(controller.setPreference("light"), /write unavailable/);
    assert.equal(controller.getSnapshot().preference, "dark");
    assert.equal(controller.getSnapshot().saveState, "failed");
    assert.equal(reads, 3);
    assert.equal(stored, "dark");
    writable = true;
    await controller.setPreference("light");
    assert.equal(controller.getSnapshot().preference, "light");
    assert.equal(controller.getSnapshot().saveState, "idle");
    assert.equal(stored, "light");
  } finally {
    unmount();
  }
});

test("a default intent can become durable after an unavailable initial read", async () => {
  let stored = "dark";
  const { controller, unmount } = harness({
    getItem() { throw new Error("read unavailable"); },
    setItem(_, value) { stored = value; },
  });
  try {
    await controller.restore();
    await controller.setPreference("system");
    assert.equal(stored, "system");
    assert.equal(controller.getSnapshot().saveState, "idle");
  } finally {
    unmount();
  }
});

test("expired restoration permits an explicit durable choice and ignores a late read", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const read = deferred();
  let stored = "dark";
  let writes = 0;
  const { controller, unmount } = harness({
    getItem: () => read.promise,
    setItem(_, value) { writes++; stored = value; },
  });
  try {
    const restoring = controller.restore();
    t.mock.timers.tick(20000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(controller.getSnapshot().ready, true);
    assert.equal(controller.getSnapshot().preference, "system");
    assert.equal(controller.canSelectPreference(), true);
    await restoring;
    await controller.setPreference("system");
    read.resolve("dark");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(writes, 1);
    assert.equal(stored, "system");
    assert.equal(controller.getSnapshot().preference, "system");
  } finally {
    unmount();
  }
});

test("unconfirmed storage writes remain exclusive until native settlement", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const succeeds of [true, false]) {
    const write = deferred();
    let writes = 0;
    const { controller, unmount } = harness({
      getItem: () => "light",
      setItem() { writes++; return write.promise; },
    });
    let close = unmount;
    try {
      await controller.restore();
      const first = controller.setPreference("dark");
      const second = controller.setPreference("dark");
      const outcomes = Promise.allSettled([first, second]);
      await Promise.resolve();
      t.mock.timers.tick(20000);
      assert.equal(controller.getSnapshot().saveState, "unconfirmed");
      assert.equal(controller.canSelectPreference(), false);
      assert.equal(writes, 1);
      close();
      close = controller.mount();
      assert.equal(controller.getSnapshot().saveState, "unconfirmed");
      assert.equal(controller.canSelectPreference(), false);
      if (succeeds) write.resolve();
      else write.reject(new Error("storage failure"));
      const settled = await outcomes;
      assert.deepEqual(settled.map(result => result.status), succeeds ? ["fulfilled", "fulfilled"] : ["rejected", "rejected"]);
      assert.equal(controller.getSnapshot().saveState, succeeds ? "idle" : "failed");
      assert.equal(controller.getSnapshot().preference, succeeds ? "dark" : "light");
      assert.equal(controller.canSelectPreference(), true);
      assert.equal(writes, 1);
    } finally {
      close();
    }
  }
});

test("failed save recovery cannot wait forever for an unavailable baseline", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const read = deferred();
  let writable = false;
  let stored = "dark";
  const { controller, unmount } = harness({
    getItem: () => read.promise,
    setItem(_, value) {
      if (!writable) throw new Error("storage failure");
      stored = value;
    },
  });
  try {
    const failed = assert.rejects(controller.setPreference("light"), /storage failure/);
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(20000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(controller.getSnapshot().saveState, "failed");
    assert.equal(controller.canSelectPreference(), true);
    await failed;
    writable = true;
    await controller.setPreference("system");
    read.resolve("dark");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stored, "system");
    assert.equal(controller.getSnapshot().preference, "system");
  } finally {
    unmount();
  }
});

test("a rejected native write invalidates the prior persistence receipt; selecting the restored choice must write again", async () => {
  for (const persistedDespiteRejection of [false, true]) {
    let stored = "light";
    let visible = stored;
    const writes = [];
    const { controller, unmount } = harness({
      getItem: () => visible,
      setItem(_, value) {
        writes.push(value);
        visible = value;
        if (value === "dark") {
          if (persistedDespiteRejection) stored = value;
          throw new Error("native commit outcome uncertain");
        }
        stored = value;
      },
    });
    try {
      await controller.restore();
      await assert.rejects(controller.setPreference("dark"), /outcome uncertain/);
      assert.equal(controller.getSnapshot().preference, "light");
      assert.equal(controller.getSnapshot().saveState, "failed");
      assert.equal(controller.canSelectPreference(), true);
      await controller.setPreference("light");
      assert.deepEqual(writes, ["dark", "light"]);
      assert.equal(visible, "light");
      assert.equal(stored, "light");
      assert.equal(controller.getSnapshot().saveState, "idle");
      await controller.setPreference("light");
      assert.deepEqual(writes, ["dark", "light"], "confirmed no-op must still avoid a redundant write");
    } finally {
      unmount();
    }
  }
});

test("readback after an uncertain first write is a fallback, not a persistence receipt", async () => {
  let stored = "light";
  let visible = stored;
  let writes = 0;
  const { controller, unmount } = harness({
    getItem: () => visible,
    setItem(_, value) {
      visible = value;
      if (++writes === 1) throw new Error("uncertain first write");
      stored = value;
    },
  });
  try {
    await assert.rejects(controller.setPreference("dark"), /uncertain first write/);
    assert.equal(controller.getSnapshot().preference, "dark");
    assert.equal(controller.getSnapshot().saveState, "failed");
    assert.equal(stored, "light");
    await controller.setPreference("dark");
    assert.equal(stored, "dark");
    assert.equal(writes, 2);
    assert.equal(controller.getSnapshot().saveState, "idle");
  } finally {
    unmount();
  }
});



test("failed appearance admission retires the lease and permits a fresh mount", async () => {
  for (const fault of ["subscribe", "sample", "apply"]) {
    let failing = false;
    let reads = 0;
    const attemptedWrites = [];
    const listeners = new Set();
    const retained = [];
    const appearance = {
      getColorScheme() {
        if (failing && fault === "sample") throw Error("sample failed");
        return "dark";
      },
      addChangeListener(callback) {
        if (failing && fault === "subscribe") throw Error("subscribe failed");
        retained.push(callback);
        listeners.add(callback);
        return { remove() { listeners.delete(callback); } };
      },
      setColorScheme() {
        if (failing && fault === "apply") {
          assert.equal(controller.canSelectPreference(), false);
          for (const listener of listeners) listener({ colorScheme: "dark" });
          attemptedWrites.push(controller.setPreference("light"));
          throw Error("apply failed");
        }
      },
    };
    const controller = createMobileAppearanceController({
      storage: { getItem: async () => { reads++; return null; }, setItem: async () => {} },
      key: "test.theme", appearance,
    });
    if (fault === "apply") {
      const release = controller.mount();
      await controller.restore();
      release();
    }
    failing = true;
    assert.throws(() => controller.mount(), new RegExp(`${fault} failed`));
    for (const write of attemptedWrites) await assert.rejects(write, /not mounted/);
    assert.equal(listeners.size, 0);
    assert.equal(controller.canSelectPreference(), false);
    await assert.rejects(controller.setPreference("light"), /not mounted/);
    failing = false;
    const release = controller.mount();
    await controller.restore();
    assert.equal(controller.getSnapshot().themeName, "dark");
    assert.equal(controller.canSelectPreference(), true);
    assert.equal(listeners.size, 1);
    assert.equal(reads, 1);
    for (const stale of retained.slice(0, -1)) stale({ colorScheme: "light" });
    assert.equal(controller.getSnapshot().themeName, "dark");
    release();
    assert.equal(listeners.size, 0);
  }
});

test("appearance samples current system facts only after listener admission", async () => {
  for (const duringSample of [false, true]) {
    let scheme = "light";
    let listener;
    const appearance = {
      getColorScheme() {
        if (duringSample && listener && scheme === "light") {
          scheme = "dark";
          listener({ colorScheme: "dark" });
          return "light";
        }
        return scheme;
      },
      addChangeListener(callback) {
        if (!duringSample) scheme = "dark";
        listener = callback;
        return { remove() { listener = undefined; } };
      },
    };
    const controller = createMobileAppearanceController({ storage: noStorage, key: "test.theme", appearance });
    const release = controller.mount();
    await controller.restore();
    assert.equal(controller.getSnapshot().themeName, "dark");
    release();
  }
});

test("appearance admission preserves failure and cleanup errors without retaining authority", () => {
  let failing = false;
  const retained = [];
  const controller = createMobileAppearanceController({
    storage: noStorage, key: "test.theme",
    appearance: {
      getColorScheme() {
        if (failing) throw Error("sample failed");
        return "light";
      },
      addChangeListener(callback) {
        retained.push(callback);
        return { remove() { if (failing) throw Error("cleanup failed"); } };
      },
    },
  });
  failing = true;
  assert.throws(() => controller.mount(), error => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors.map(cause => cause.message), ["sample failed", "cleanup failed"]);
    return true;
  });
  failing = false;
  const release = controller.mount();
  retained[0]({ colorScheme: "dark" });
  assert.equal(controller.getSnapshot().themeName, "light");
  release();
});

test("appearance restoration uses the canonical elapsed deadline and never certifies an invalid clock", async t => {
  let now = 100;
  t.mock.method(performance, "now", () => now);
  for (const invalid of [NaN, Infinity, -1]) {
    now = invalid;
    let reads = 0, writes = 0;
    const { controller, unmount } = harness({
      getItem: async () => { reads++; return "dark"; },
      setItem: async () => { writes++; },
    });
    try {
      await controller.restore();
      assert.equal(reads, 0);
      assert.equal(controller.getSnapshot().preference, "system");
      assert.ok(Object.isFrozen(controller.getSnapshot()));
      await controller.setPreference("system");
      assert.equal(writes, 1, "unavailable restoration is not a persistence receipt");
    } finally { unmount(); }
  }
  for (const end of [99, NaN, Infinity, 20100, 20099]) {
    now = 100;
    const read = deferred();
    const { controller, unmount } = harness({ getItem: () => read.promise, setItem: async () => {} });
    try {
      const restoring = controller.restore();
      now = end;
      read.resolve("dark");
      await restoring;
      assert.equal(controller.getSnapshot().preference, end === 20099 ? "dark" : "system");
    } finally { unmount(); }
  }
});

function sharedStorage(initial = null) {
  let value = initial;
  const writes = [];
  const subscribers = new Set();
  const events = [];
  const faults = { read: false, write: false };
  function invalidate(sender) {
    for (const entry of subscribers) {
      if (entry.sender !== sender) events.push(entry.notify);
    }
  }
  return {
    writes, faults, subscribers,
    value: () => value,
    change(next) { value = next; invalidate(undefined); },
    deliver() { for (const notify of events.splice(0)) notify(); },
    port() {
      const sender = {};
      return {
        getItem(key) {
          assert.equal(key, "test.theme");
          if (faults.read) throw Error("storage read failed");
          return value;
        },
        setItem(key, next) {
          assert.equal(key, "test.theme");
          writes.push(next);
          if (faults.write) throw Error("storage write failed");
          if (next !== value) {
            value = next;
            invalidate(sender);
          }
        },
        subscribe(key, notify) {
          assert.equal(key, "test.theme");
          const entry = { sender, notify };
          subscribers.add(entry);
          return { remove() { subscribers.delete(entry); } };
        },
      };
    },
  };
}

test("shared storage changes synchronize other controllers and stale same-choice intents still write", async () => {
  const shared = sharedStorage();
  const first = harness(shared.port()), second = harness(shared.port());
  try {
    await Promise.all([first.controller.restore(), second.controller.restore()]);
    await first.controller.setPreference("light");
    shared.deliver();
    assert.equal(second.controller.getSnapshot().preference, "light");
    await second.controller.setPreference("dark");
    assert.equal(first.controller.getSnapshot().preference, "light");
    await first.controller.setPreference("light");
    assert.equal(shared.value(), "light");
    assert.deepEqual(shared.writes, ["light", "dark", "light"]);
    shared.deliver();
    assert.equal(first.controller.getSnapshot().preference, "light");
    assert.equal(second.controller.getSnapshot().preference, "light");
    assert.deepEqual(shared.writes, ["light", "dark", "light"], "external observation must not write");
  } finally { first.unmount(); second.unmount(); }
  assert.equal(shared.subscribers.size, 0);
});

test("shared invalidations read the current value, handle removal and invalid values, and respect mount ownership", async () => {
  const shared = sharedStorage("light");
  const { controller, unmount, applied } = harness(shared.port());
  await controller.restore();
  shared.change("dark");
  shared.change("system");
  shared.deliver();
  assert.equal(controller.getSnapshot().preference, "system");
  shared.change("dark");
  unmount();
  shared.deliver();
  assert.equal(controller.getSnapshot().preference, "system");
  assert.equal(shared.subscribers.size, 0);
  const release = controller.mount();
  try {
    await controller.restore();
    assert.equal(controller.getSnapshot().preference, "dark");
    shared.change(null);
    shared.deliver();
    assert.equal(controller.getSnapshot().preference, "system");
    shared.change("light");
    shared.deliver();
    shared.change("invalid");
    shared.deliver();
    assert.equal(controller.getSnapshot().preference, "system");
    assert.equal(applied.at(-1), "unspecified");
    assert.deepEqual(shared.writes, []);
  } finally { release(); }
  assert.equal(shared.subscribers.size, 0);
});

test("shared failure reconciles the actual current preference without certifying or replaying the failed write", async () => {
  const shared = sharedStorage("light");
  const { controller, unmount } = harness(shared.port());
  try {
    await controller.restore();
    shared.change("dark");
    shared.faults.write = true;
    await assert.rejects(controller.setPreference("system"), /storage write failed/);
    assert.equal(controller.getSnapshot().preference, "dark");
    assert.equal(controller.getSnapshot().saveState, "failed");
    shared.deliver();
    assert.equal(controller.getSnapshot().saveState, "failed");
    assert.deepEqual(shared.writes, ["system"]);
    shared.faults.write = false;
    await controller.setPreference("dark");
    assert.equal(controller.getSnapshot().saveState, "idle");
    assert.deepEqual(shared.writes, ["system", "dark"]);
  } finally { unmount(); }
});

test("shared read unavailability does not suppress an explicit same-choice write", async () => {
  const shared = sharedStorage("dark");
  const { controller, unmount } = harness(shared.port());
  try {
    await controller.restore();
    shared.faults.read = true;
    shared.change("light");
    shared.deliver();
    assert.equal(controller.getSnapshot().preference, "dark");
    await controller.setPreference("dark");
    assert.equal(shared.value(), "dark");
    await controller.setPreference("dark");
    assert.deepEqual(shared.writes, ["dark", "dark"]);
    shared.faults.read = false;
    shared.change("light");
    shared.deliver();
    assert.equal(controller.getSnapshot().preference, "light");
  } finally { unmount(); }
});
