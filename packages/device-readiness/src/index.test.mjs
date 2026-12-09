import assert from "node:assert/strict";
import { test } from "node:test";
import { createDeviceLocationController, createDeviceNotificationController, describeDeviceNotification, deviceNotificationCopy } from "./index.ts";

const settle = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve, reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
function harness(granted = false, canAskAgain = true) {
  let permission = { granted, canAskAgain };
  let services = false;
  const calls = { permission: 0, services: 0, request: 0, settings: 0 };
  const port = {
    getPermission: async () => permission,
    getServices: async () => services,
    requestPermission: async () => {},
    openSettings: async () => {},
  };
  const owner = createDeviceLocationController({
    getPermission: () => { calls.permission++; return port.getPermission(); },
    getServices: () => { calls.services++; return port.getServices(); },
    requestPermission: () => { calls.request++; return port.requestPermission(); },
    openSettings: () => { calls.settings++; return port.openSettings(); },
  });
  return { owner, calls, port, setFacts(next, enabled) { permission = next; services = enabled; } };
}

test("focus reads current device facts without prompting and snapshots remain stable", async () => {
  const { owner, calls } = harness();
  const initial = owner.getSnapshot();
  assert.equal(initial.kind, "checking");
  assert.equal(owner.getServerSnapshot(), initial);
  assert.equal(owner.getSnapshot(), initial);
  let notifications = 0;
  const unsubscribe = owner.subscribe(() => { notifications++; });
  const focus = owner.focus(true, () => true);
  await settle();
  assert.deepEqual(owner.getSnapshot(), { kind: "ready", granted: false, servicesEnabled: false, action: "request-permission" });
  assert.deepEqual(calls, { permission: 1, services: 1, request: 0, settings: 0 });
  assert.ok(notifications > 0);
  const count = notifications;
  unsubscribe();
  focus.dispose();
  assert.equal(notifications, count);
});

test("non-active focus and duplicate activation do not read or prompt", async () => {
  const { owner, calls } = harness();
  const focus = owner.focus(false, () => true);
  await settle();
  assert.equal(calls.permission, 0);
  focus.setActive(false);
  focus.setActive(true);
  focus.setActive(true);
  await settle();
  assert.equal(calls.permission, 1);
  assert.equal(calls.request, 0);
  focus.dispose();
  focus.setActive(true);
  assert.equal(calls.permission, 1);
});

test("foreground permission command is explicit single flight and re-reads authoritative facts", async () => {
  const { owner, port, calls, setFacts } = harness();
  const focus = owner.focus(true, () => true);
  await settle();
  const stale = owner.getSnapshot();
  const dialog = deferred();
  port.requestPermission = () => dialog.promise;
  const first = owner.command(stale);
  await owner.command(stale);
  assert.equal(calls.request, 1);
  assert.equal(owner.getSnapshot().kind, "checking");
  setFacts({ granted: true, canAskAgain: true }, true);
  dialog.resolve({ granted: false });
  await first;
  await settle();
  assert.deepEqual(owner.getSnapshot(), { kind: "ready", granted: true, servicesEnabled: true, action: null });
  await owner.command(stale);
  await owner.command(owner.getSnapshot());
  assert.equal(calls.request, 1);
  assert.equal(calls.permission, 2);
  focus.dispose();
});

test("permanent denial opens only settings and waits across foreground transitions", async () => {
  const { owner, port, calls, setFacts } = harness(false, false);
  const focus = owner.focus(true, () => true);
  await settle();
  const old = owner.getSnapshot();
  const dialog = deferred();
  port.openSettings = () => dialog.promise;
  const first = owner.command(old);
  await owner.command(old);
  focus.setActive(false);
  focus.setActive(true);
  await settle();
  assert.equal(calls.permission, 1);
  assert.equal(calls.settings, 1);
  assert.equal(calls.request, 0);
  assert.equal(owner.getSnapshot().kind, "checking");
  setFacts({ granted: true, canAskAgain: true }, true);
  dialog.resolve();
  await first;
  await settle();
  assert.equal(calls.permission, 2);
  assert.equal(owner.getSnapshot().granted, true);
  focus.dispose();
});

test("refresh invalidates stale actions and late reads after background", async () => {
  const { owner, port, calls } = harness();
  const focus = owner.focus(true, () => true);
  await settle();
  const stale = owner.getSnapshot();
  const old = deferred();
  port.getPermission = () => old.promise;
  const reading = owner.refresh(stale);
  await owner.refresh(stale);
  focus.setActive(false);
  await owner.command(stale);
  assert.equal(calls.request, 0);
  port.getPermission = async () => ({ granted: true, canAskAgain: true });
  focus.setActive(true);
  await settle();
  old.resolve({ granted: false, canAskAgain: true });
  await reading;
  assert.equal(owner.getSnapshot().granted, true);
  assert.equal(calls.permission, 3);
  focus.dispose();
});

test("read failures and current native command failures expose retry without fake permission", async () => {
  const { owner, port, calls } = harness();
  const original = port.getServices;
  port.getServices = async () => { throw Error("services unavailable"); };
  const focus = owner.focus(true, () => true);
  await settle();
  assert.equal(owner.getSnapshot().kind, "unavailable");
  port.getServices = original;
  await owner.refresh(owner.getSnapshot());
  assert.equal(owner.getSnapshot().kind, "ready");
  for (const key of ["requestPermission", "openSettings"]) {
    port.getPermission = async () => ({ granted: false, canAskAgain: key === "requestPermission" });
    await owner.refresh(owner.getSnapshot());
    port[key] = async () => { throw Error("native command failed"); };
    await owner.command(owner.getSnapshot());
    assert.equal(owner.getSnapshot().kind, "unavailable");
    await owner.refresh(owner.getSnapshot());
    assert.equal(owner.getSnapshot().kind, "ready");
  }
  assert.equal(calls.request, 1);
  assert.equal(calls.settings, 1);
  focus.dispose();
});

test("old dialog success or failure cannot publish into a newer focus without fresh facts", async () => {
  for (const fails of [false, true]) {
    const { owner, port, calls, setFacts } = harness();
    const first = owner.focus(true, () => true);
    await settle();
    const old = owner.getSnapshot();
    const dialog = deferred();
    port.requestPermission = () => dialog.promise;
    const pending = owner.command(old);
    first.dispose();
    const next = owner.focus(true, () => true);
    await settle();
    assert.equal(calls.permission, 1);
    await owner.command(old);
    setFacts({ granted: true, canAskAgain: true }, true);
    if (fails) dialog.reject(Error("old failure")); else dialog.resolve();
    await pending;
    await settle();
    assert.equal(owner.getSnapshot().granted, true);
    assert.equal(calls.permission, 2);
    assert.equal(calls.request, 1);
    first.setActive(true);
    first.dispose();
    assert.equal(owner.getSnapshot().granted, true);
    next.dispose();
  }
});

test("dialog completion when inactive does not read until active again", async () => {
  for (const blur of [false, true]) {
    const { owner, port, calls, setFacts } = harness();
    const focus = owner.focus(true, () => true);
    await settle();
    const dialog = deferred();
    port.requestPermission = () => dialog.promise;
    const pending = owner.command(owner.getSnapshot());
    if (blur) focus.dispose(); else focus.setActive(false);
    setFacts({ granted: true, canAskAgain: true }, true);
    dialog.resolve();
    await pending;
    assert.equal(calls.permission, 1);
    const next = blur ? owner.focus(true, () => true) : focus;
    if (!blur) focus.setActive(true);
    await settle();
    assert.equal(calls.permission, 2);
    assert.equal(owner.getSnapshot().granted, true);
    next.dispose();
  }
});

test("a superseded focus cannot dispose the current scope or publish a late result", async () => {
  const { owner, port, calls } = harness();
  const delayed = deferred();
  port.getPermission = () => delayed.promise;
  const old = owner.focus(true, () => true);
  port.getPermission = async () => ({ granted: true, canAskAgain: true });
  const next = owner.focus(true, () => true);
  await settle();
  old.dispose();
  delayed.resolve({ granted: false, canAskAgain: true });
  await settle();
  assert.equal(owner.getSnapshot().granted, true);
  assert.equal(calls.permission, 2);
  next.dispose();
});

function notificationHarness(platform = "android", permission = { granted: false }) {
  let current = permission;
  const calls = { reads: 0, opens: 0 };
  const port = {
    read: async () => current,
    open: async () => {},
  };
  const owner = createDeviceNotificationController({
    platform,
    iosAuthorization: { NOT_DETERMINED: 0, DENIED: 1, AUTHORIZED: 2, PROVISIONAL: 3, EPHEMERAL: 4 },
    getPermission: () => { calls.reads++; return port.read(); },
    openSettings: () => { calls.opens++; return port.open(); },
  });
  return { owner, calls, port, setPermission(value) { current = value; } };
}

test("notification scope reads native permission only when supported and active", async () => {
  for (const platform of ["web", "windows"]) {
    const { owner, calls } = notificationHarness(platform);
    const focus = owner.focus(true, () => true);
    focus.setActive(false);
    focus.setActive(true);
    await settle();
    await owner.refresh(owner.getSnapshot());
    await owner.command(owner.getSnapshot());
    assert.deepEqual(calls, { reads: 0, opens: 0 });
    focus.dispose();
  }
  const { owner, calls } = notificationHarness();
  const focus = owner.focus(false, () => true);
  await settle();
  assert.equal(calls.reads, 0);
  focus.setActive(true);
  focus.setActive(true);
  await settle();
  assert.deepEqual(calls, { reads: 1, opens: 0 });
  assert.deepEqual(owner.getSnapshot(), { kind: "ready", permission: "denied" });
  focus.dispose();
  assert.equal(owner.getSnapshot().kind, "checking");
});

test("iOS limited authorization never becomes unrestricted; Android ignores iOS metadata", async () => {
  for (const [platform, permission, expected] of [
    ["ios", { granted: true, ios: { status: 3 } }, "limited"],
    ["ios", { granted: false, ios: { status: 4 } }, "limited"],
    ["ios", { granted: true, ios: { status: 2 } }, "granted"],
    ["ios", { granted: false, ios: { status: 1 } }, "denied"],
    ["android", { granted: true, ios: { status: 3 } }, "granted"],
  ]) {
    const { owner } = notificationHarness(platform, permission);
    const focus = owner.focus(true, () => true);
    await settle();
    assert.deepEqual(owner.getSnapshot(), { kind: "ready", permission: expected });
    focus.dispose();
  }
});

test("notification settings launch is explicit single flight and completion reads fresh facts", async () => {
  const { owner, calls, port, setPermission } = notificationHarness();
  const focus = owner.focus(true, () => true);
  await settle();
  const old = owner.getSnapshot();
  const dialog = deferred();
  port.open = () => dialog.promise;
  const pending = owner.command(old);
  await owner.command(old);
  await owner.refresh(owner.getSnapshot());
  assert.equal(owner.getSnapshot().kind, "opening");
  assert.deepEqual(calls, { reads: 1, opens: 1 });
  focus.setActive(false);
  focus.setActive(true);
  await settle();
  assert.equal(owner.getSnapshot().kind, "opening");
  assert.equal(calls.reads, 1);
  setPermission({ granted: true });
  dialog.resolve();
  await pending;
  assert.deepEqual(owner.getSnapshot(), { kind: "ready", permission: "granted" });
  await owner.command(old);
  assert.deepEqual(calls, { reads: 2, opens: 1 });
  focus.dispose();
});

test("notification settings may recover read failure; native launch failure is distinct", async () => {
  const { owner, calls, port } = notificationHarness();
  port.read = async () => { throw Error("read"); };
  const focus = owner.focus(true, () => true);
  await settle();
  assert.equal(owner.getSnapshot().kind, "unavailable");
  port.open = async () => { throw Error("open"); };
  await owner.command(owner.getSnapshot());
  assert.equal(owner.getSnapshot().kind, "settings-failed");
  port.read = async () => ({ granted: true });
  await owner.refresh(owner.getSnapshot());
  assert.deepEqual(owner.getSnapshot(), { kind: "ready", permission: "granted" });
  port.open = async () => {};
  await owner.command(owner.getSnapshot());
  assert.deepEqual(calls, { reads: 3, opens: 2 });
  focus.dispose();
});

test("old notification reads cannot publish across a newer active focus", async () => {
  const { owner, port } = notificationHarness();
  const delayed = deferred();
  port.read = () => delayed.promise;
  const first = owner.focus(true, () => true);
  first.setActive(false);
  port.read = async () => ({ granted: false });
  first.setActive(true);
  await settle();
  delayed.resolve({ granted: true });
  await settle();
  assert.deepEqual(owner.getSnapshot(), { kind: "ready", permission: "denied" });
  first.dispose();
});

test("obsolete notification settings failure does not contaminate a replacement focus", async () => {
  const { owner, calls, port, setPermission } = notificationHarness();
  const first = owner.focus(true, () => true);
  await settle();
  const old = owner.getSnapshot();
  const dialog = deferred();
  port.open = () => dialog.promise;
  const pending = owner.command(old);
  first.dispose();
  const replacement = owner.focus(true, () => true);
  await settle();
  assert.equal(owner.getSnapshot().kind, "opening");
  setPermission({ granted: true });
  dialog.reject(Error("obsolete"));
  await pending;
  assert.deepEqual(owner.getSnapshot(), { kind: "ready", permission: "granted" });
  await owner.command(old);
  assert.deepEqual(calls, { reads: 2, opens: 1 });
  replacement.dispose();
});


test("native permission facts must arrive before the monotonic deadline independently of timer dispatch", async t => {
  let now = 100;
  t.mock.method(performance, "now", () => now);
  for (const kind of ["location", "notification"]) {
    for (const elapsed of [19999, 20000, 20001]) {
      const h = kind === "location" ? harness() : notificationHarness();
      const delayed = deferred();
      if (kind === "location") h.port.getPermission = () => delayed.promise;
      else h.port.read = () => delayed.promise;
      const focus = h.owner.focus(true, () => true);
      now += elapsed;
      delayed.resolve({ granted: true, canAskAgain: true });
      await settle();
      assert.equal(h.owner.getSnapshot().kind, elapsed < 20000 ? "ready" : "unavailable", `${kind}:${elapsed}`);
      focus.dispose();
    }
  }
});

test("native command is not dispatched if busy publication synchronously invalidates the initiating focus", async () => {
  for (const kind of ["location", "notification"]) {
    const h = kind === "location" ? harness() : notificationHarness();
    const focus = h.owner.focus(true, () => true);
    await settle();
    const ready = h.owner.getSnapshot();
    let replacement;
    const unsubscribe = h.owner.subscribe(() => {
      if (h.owner.getSnapshot().kind === (kind === "location" ? "checking" : "opening") && !replacement) {
        unsubscribe();
        focus.dispose();
        replacement = h.owner.focus(true, () => true);
      }
    });
    await h.owner.command(ready);
    await settle();
    assert.equal(kind === "location" ? h.calls.request : h.calls.opens, 0, kind);
    assert.equal(h.owner.getSnapshot().kind, "ready");
    assert.notEqual(h.owner.getSnapshot(), ready);
    replacement.dispose();
  }
});

test("read admission rechecks cancellation and elapsed time after synchronous publication", async t => {
  let now = 100;
  t.mock.method(performance, "now", () => now);
  for (const kind of ["location", "notification"]) {
    for (const cancel of [true, false]) {
      const h = kind === "location" ? harness() : notificationHarness();
      const focus = h.owner.focus(true, () => true);
      await settle();
      const ready = h.owner.getSnapshot();
      const unsubscribe = h.owner.subscribe(() => {
        if (h.owner.getSnapshot().kind !== "checking") return;
        unsubscribe();
        if (cancel) focus.setActive(false);
        else now += 20000;
      });
      await h.owner.refresh(ready);
      assert.equal(kind === "location" ? h.calls.permission : h.calls.reads, 1);
      assert.equal(h.owner.getSnapshot().kind, cancel ? "checking" : "unavailable");
      focus.dispose();
    }
  }
});

test("a command cannot inherit authority from a new revision of the same focus", async () => {
  for (const kind of ["location", "notification"]) {
    for (const regain of [true, false]) {
      const h = kind === "location" ? harness() : notificationHarness();
      const focus = h.owner.focus(true, () => true);
      await settle();
      const ready = h.owner.getSnapshot();
      const unsubscribe = h.owner.subscribe(() => {
        unsubscribe();
        focus.setActive(false);
        if (regain) focus.setActive(true);
      });
      await h.owner.command(ready);
      await settle();
      assert.equal(kind === "location" ? h.calls.request : h.calls.opens, 0);
      assert.equal(h.owner.getSnapshot().kind, regain ? "ready" : "checking");
      focus.dispose();
    }
  }
});

test("stalled location read expires and retry ignores its late result", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { owner, port, calls } = harness();
  const stalled = deferred();
  port.getPermission = () => stalled.promise;
  const focus = owner.focus(true, () => true);
  t.mock.timers.tick(20000);
  await settle();
  assert.equal(owner.getSnapshot().kind, "unavailable");
  port.getPermission = async () => ({ granted: true, canAskAgain: true });
  await owner.refresh(owner.getSnapshot());
  assert.equal(owner.getSnapshot().granted, true);
  stalled.resolve({ granted: false, canAskAgain: false });
  await settle();
  assert.equal(owner.getSnapshot().granted, true);
  assert.equal(calls.request, 0);
  focus.dispose();
});

test("stalled notification read expires and late rejection cannot overwrite a fresh read", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { owner, port, calls } = notificationHarness();
  const stalled = deferred();
  port.read = () => stalled.promise;
  const focus = owner.focus(true, () => true);
  t.mock.timers.tick(20000);
  await settle();
  assert.equal(owner.getSnapshot().kind, "unavailable");
  port.read = async () => ({ granted: true });
  await owner.refresh(owner.getSnapshot());
  stalled.reject(Error("late"));
  await settle();
  assert.deepEqual(owner.getSnapshot(), { kind: "ready", permission: "granted" });
  assert.equal(calls.opens, 0);
  focus.dispose();
});

test("iOS notification status, not a conflicting root flag, owns permission classification", async () => {
  for (const [permission, expected] of [
    [{ granted: true, ios: { status: 0 } }, { kind: "ready", permission: "denied" }],
    [{ granted: true, ios: { status: 1 } }, { kind: "ready", permission: "denied" }],
    [{ granted: false, ios: { status: 2 } }, { kind: "ready", permission: "granted" }],
    [{ granted: true }, { kind: "unavailable" }],
    [{ granted: true, ios: { status: 99 } }, { kind: "unavailable" }],
  ]) {
    const { owner } = notificationHarness("ios", permission);
    const focus = owner.focus(true, () => true);
    await settle();
    assert.deepEqual(owner.getSnapshot(), expected);
    focus.dispose();
  }
});

test("shared notification presentation distinguishes all permission and operation states", () => {
  const cases = [
    [{ kind: "checking" }, "جارٍ التحقق من إذن الإشعارات…", "secondary", "polite", null, false],
    [{ kind: "opening" }, "جارٍ فتح الإعدادات…", "secondary", "polite", null, false],
    [{ kind: "settings-failed" }, "تعذّر فتح إعدادات التطبيق. حاول مجددًا.", "warning", "alert", "settings-error", true],
    [{ kind: "unavailable" }, "تعذّر التحقق من الإذن. أعد المحاولة.", "warning", "alert", "read-error", true],
    [{ kind: "ready", permission: "granted" }, "إذن الإشعارات ممنوح", "success", "none", "permission", true],
    [{ kind: "ready", permission: "limited" }, "إذن الإشعارات محدود", "warning", "none", "permission", true],
    [{ kind: "ready", permission: "denied" }, "إذن الإشعارات غير ممنوح", "warning", "none", "permission", true],
  ];
  for (const [reading, message, tone, feedback, status, canAct] of cases) {
    assert.deepEqual(describeDeviceNotification(reading, true), { message, tone, feedback, status, canAct });
    assert.deepEqual(describeDeviceNotification(reading, false), {
      message: "يمكنك إدارة إذن الإشعارات من تطبيق الهاتف.",
      tone: "secondary", feedback: "none", status: null, canAct: false,
    });
  }
  assert.equal(deviceNotificationCopy.scope, "هذه حالة إذن الجهاز فقط، وليست تأكيدًا على تفعيل إشعارات الطلبات أو وصولها.");
});

test("location readiness rejects malformed native facts and recovers only from verified booleans", async () => {
  const { owner, port, calls } = harness();
  const focus = owner.focus(true, () => true);
  await settle();
  const invalid = [
    [{ granted: "false", canAskAgain: true }, true],
    [{ granted: false, canAskAgain: "false" }, true],
    [{ granted: true, canAskAgain: false }, "false"],
    [{ granted: 1, canAskAgain: true }, false],
    [{ granted: false }, true],
    [null, false],
    [{ granted: false, canAskAgain: false }, null],
  ];
  for (const [permission, services] of invalid) {
    port.getPermission = async () => permission;
    port.getServices = async () => services;
    await owner.refresh(owner.getSnapshot());
    assert.deepEqual(owner.getSnapshot(), { kind: "unavailable" });
    await owner.command(owner.getSnapshot());
  }
  assert.equal(calls.request, 0);
  assert.equal(calls.settings, 0);
  for (const granted of [false, true]) {
    for (const canAskAgain of [false, true]) {
      for (const servicesEnabled of [false, true]) {
        port.getPermission = async () => ({ granted, canAskAgain });
        port.getServices = async () => servicesEnabled;
        await owner.refresh(owner.getSnapshot());
        assert.deepEqual(owner.getSnapshot(), { kind: "ready", granted, servicesEnabled,
          action: granted ? null : canAskAgain ? "request-permission" : "permission-settings" });
      }
    }
  }
  focus.dispose();
});

test("notification readiness rejects malformed Android facts and missing iOS authority", async () => {
  for (const [platform, permission] of [
    ["android", null], ["android", {}], ["android", { granted: "false" }],
    ["android", { granted: 1 }], ["ios", null], ["ios", { granted: true, ios: { status: "2" } }],
  ]) {
    const { owner, port } = notificationHarness(platform, permission);
    const focus = owner.focus(true, () => true);
    await settle();
    assert.deepEqual(owner.getSnapshot(), { kind: "unavailable" });
    port.read = async () => platform === "ios" ? { granted: false, ios: { status: 2 } } : { granted: true };
    await owner.refresh(owner.getSnapshot());
    assert.deepEqual(owner.getSnapshot(), { kind: "ready", permission: "granted" });
    focus.dispose();
  }
});

test("granted location with disabled services opens only the native service settings explicitly", async () => {
  let enabled = false;
  let opens = 0;
  const owner = createDeviceLocationController({
    getPermission: async () => ({ granted: true, canAskAgain: true }),
    getServices: async () => enabled,
    requestPermission: async () => assert.fail("permission already granted"),
    openSettings: async () => assert.fail("app permission settings is not device location settings"),
    openServicesSettings: async () => { opens++; },
  });
  const focus = owner.focus(true, () => true);
  await settle();
  assert.equal(opens, 0);
  const old = owner.getSnapshot();
  assert.equal(old.action, "service-settings");
  await owner.command(old);
  assert.equal(opens, 1);
  assert.equal(owner.getSnapshot().servicesEnabled, false);
  enabled = true;
  await owner.refresh(owner.getSnapshot());
  assert.equal(owner.getSnapshot().action, null);
  await owner.command(owner.getSnapshot());
  assert.equal(opens, 1);
  focus.dispose();
});

test("service settings share the current foreground command slot and cannot fabricate readiness", async () => {
  const dialog = deferred();
  let permission = { granted: false, canAskAgain: false };
  let enabled = false;
  let opens = 0;
  let permissions = 0;
  const owner = createDeviceLocationController({
    getPermission: async () => permission,
    getServices: async () => enabled,
    requestPermission: async () => assert.fail("unexpected permission prompt"),
    openSettings: async () => { permissions++; },
    openServicesSettings: () => { opens++; return dialog.promise; },
  });
  const focus = owner.focus(true, () => true);
  await settle();
  assert.equal(owner.getSnapshot().action, "permission-settings");
  await owner.command(owner.getSnapshot());
  assert.equal(permissions, 1);
  assert.equal(opens, 0);
  permission = { granted: true, canAskAgain: true };
  await owner.refresh(owner.getSnapshot());
  const old = owner.getSnapshot();
  const command = owner.command(old);
  await owner.command(old);
  focus.setActive(false);
  focus.setActive(true);
  await settle();
  assert.equal(opens, 1);
  assert.equal(owner.getSnapshot().kind, "checking");
  enabled = true;
  dialog.resolve();
  await command;
  assert.deepEqual(owner.getSnapshot(), { kind: "ready", granted: true, servicesEnabled: true, action: null });
  await owner.command(old);
  assert.equal(opens, 1);
  focus.dispose();
});

test("service settings failure does not grant location or silently change system services", async () => {
  const owner = createDeviceLocationController({
    getPermission: async () => ({ granted: true, canAskAgain: true }),
    getServices: async () => false,
    requestPermission: async () => assert.fail("unexpected permission prompt"),
    openSettings: async () => assert.fail("unexpected app settings"),
    openServicesSettings: async () => { throw Error("native settings unavailable"); },
  });
  const focus = owner.focus(true, () => true);
  await settle();
  await owner.command(owner.getSnapshot());
  assert.equal(owner.getSnapshot().kind, "unavailable");
  await owner.refresh(owner.getSnapshot());
  assert.equal(owner.getSnapshot().servicesEnabled, false);
  assert.equal(owner.getSnapshot().action, "service-settings");
  focus.dispose();
});

test("both device permission readers reject a corrupt initial clock before native dispatch", async t => {
  let now = NaN;
  t.mock.method(performance, "now", () => now);
  for (const make of [harness, notificationHarness]) {
    for (const invalid of [NaN, Infinity, -Infinity, -1]) {
      now = invalid;
      const h = make();
      const focus = h.owner.focus(true, () => true);
      try {
        await settle();
        assert.equal(h.owner.getSnapshot().kind, "unavailable");
        assert.equal(h.calls.permission ?? h.calls.reads, 0);
        now = 100;
        await h.owner.refresh(h.owner.getSnapshot());
        assert.equal(h.owner.getSnapshot().kind, "ready");
        assert.equal(h.calls.permission ?? h.calls.reads, 1);
      } finally { focus.dispose(); }
    }
  }
});

test("both device permission readers reject clock regression at receipt settlement", async t => {
  let now = 100;
  t.mock.method(performance, "now", () => now);
  for (const make of [harness, notificationHarness]) {
    for (const invalid of [99, NaN, Infinity, -Infinity]) {
      now = 100;
      const h = make();
      const pending = deferred();
      if ("getPermission" in h.port) h.port.getPermission = () => pending.promise;
      else h.port.read = () => pending.promise;
      const focus = h.owner.focus(true, () => true);
      try {
        now = invalid;
        pending.resolve({ granted: true, canAskAgain: true });
        await settle();
        assert.equal(h.owner.getSnapshot().kind, "unavailable");
      } finally { focus.dispose(); }
    }
  }
});


test("retired permission read cannot publish during the final clock observation", async t => {
  let onSample = () => {};
  t.mock.method(performance, "now", () => { onSample(); return 100; });
  for (const make of [harness, notificationHarness]) {
    for (const reject of [false, true]) {
      for (const replace of [false, true]) {
        const h = make();
        const old = deferred();
        const fresh = deferred();
        const setRead = read => {
          if (h.calls.permission === undefined) h.port.read = read;
          else h.port.getPermission = read;
        };
        setRead(() => old.promise);
        let focus = h.owner.focus(true, () => true);
        try {
          setRead(() => fresh.promise);
          onSample = () => {
            onSample = () => {};
            focus.setActive(false);
            if (replace) {
              focus.dispose();
              focus = h.owner.focus(true, () => true);
            } else focus.setActive(true);
          };
          if (reject) old.reject(Error("retired native failure"));
          else old.resolve({ granted: true, canAskAgain: true });
          await settle();
          assert.equal(h.calls.permission ?? h.calls.reads, 2);
          assert.equal(h.owner.getSnapshot().kind, "checking");
          fresh.resolve({ granted: false, canAskAgain: true });
          await settle();
          const next = h.owner.getSnapshot();
          assert.equal(next.kind, "ready");
          assert.equal(next.granted ?? next.permission, h.calls.permission === undefined ? "denied" : false);
        } finally { onSample = () => {}; focus.dispose(); }
      }
    }
  }
});

test("retired permission dispatch cannot start after its clock sample admits a successor", async t => {
  let onSample = () => {};
  t.mock.method(performance, "now", () => { onSample(); return 100; });
  for (const make of [harness, notificationHarness]) {
    const h = make();
    const focus = h.owner.focus(true, () => true);
    try {
      await settle();
      const pending = deferred();
      if (h.calls.permission === undefined) h.port.read = () => pending.promise;
      else h.port.getPermission = () => pending.promise;
      // The refresh's initial clock acquisition is a native call as well:
      // reserve its generation before it, and never dispatch the retired read.
      onSample = () => {
        onSample = () => {};
        focus.setActive(false);
        focus.setActive(true);
      };
      await h.owner.refresh(h.owner.getSnapshot());
      assert.equal(h.calls.permission ?? h.calls.reads, 2);
      assert.equal(h.owner.getSnapshot().kind, "checking");
      pending.resolve({ granted: true, canAskAgain: true });
      await settle();
      assert.equal(h.owner.getSnapshot().kind, "ready");
    } finally { onSample = () => {}; focus.dispose(); }
  }
});
