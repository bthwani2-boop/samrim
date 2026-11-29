import assert from "node:assert/strict";
import { test } from "node:test";
import { createDeviceLocationController } from "./device-location-controller.ts";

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
  const focus = owner.focus(true);
  await settle();
  assert.deepEqual(owner.getSnapshot(), { kind: "ready", granted: false, canAskAgain: true, servicesEnabled: false });
  assert.deepEqual(calls, { permission: 1, services: 1, request: 0, settings: 0 });
  assert.ok(notifications > 0);
  const count = notifications;
  unsubscribe();
  focus.dispose();
  assert.equal(notifications, count);
});

test("non-active focus and duplicate activation do not read or prompt", async () => {
  const { owner, calls } = harness();
  const focus = owner.focus(false);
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
  const focus = owner.focus(true);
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
  assert.deepEqual(owner.getSnapshot(), { kind: "ready", granted: true, canAskAgain: true, servicesEnabled: true });
  await owner.command(stale);
  await owner.command(owner.getSnapshot());
  assert.equal(calls.request, 1);
  assert.equal(calls.permission, 2);
  focus.dispose();
});

test("permanent denial opens only settings and waits across foreground transitions", async () => {
  const { owner, port, calls, setFacts } = harness(false, false);
  const focus = owner.focus(true);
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
  const focus = owner.focus(true);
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
  const focus = owner.focus(true);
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
    const first = owner.focus(true);
    await settle();
    const old = owner.getSnapshot();
    const dialog = deferred();
    port.requestPermission = () => dialog.promise;
    const pending = owner.command(old);
    first.dispose();
    const next = owner.focus(true);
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
    const focus = owner.focus(true);
    await settle();
    const dialog = deferred();
    port.requestPermission = () => dialog.promise;
    const pending = owner.command(owner.getSnapshot());
    if (blur) focus.dispose(); else focus.setActive(false);
    setFacts({ granted: true, canAskAgain: true }, true);
    dialog.resolve();
    await pending;
    assert.equal(calls.permission, 1);
    const next = blur ? owner.focus(true) : focus;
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
  const old = owner.focus(true);
  port.getPermission = async () => ({ granted: true, canAskAgain: true });
  const next = owner.focus(true);
  await settle();
  old.dispose();
  delayed.resolve({ granted: false, canAskAgain: true });
  await settle();
  assert.equal(owner.getSnapshot().granted, true);
  assert.equal(calls.permission, 2);
  next.dispose();
});
