import assert from "node:assert/strict";
import { test } from "node:test";
import { createDeviceLocationController, createDeviceNotificationController } from "./index.ts";
import { bindNativeDeviceFocus } from "./route-foreground.ts";

const settle = () => new Promise(resolve => setImmediate(resolve));
function notificationHarness(platform = "android", permission = { granted: false }) {
  let current = permission;
  const calls = { reads: 0, opens: 0 };
  const owner = createDeviceNotificationController({
    platform,
    iosAuthorization: { NOT_DETERMINED: 0, DENIED: 1, AUTHORIZED: 2, PROVISIONAL: 3, EPHEMERAL: 4 },
    getPermission: async () => { calls.reads++; return current; },
    openSettings: async () => { calls.opens++; },
  });
  return { owner, calls, setPermission(next) { current = next; } };
}

test("Android interaction blur retires permission facts and focus revalidates without relaunching settings", async () => {
  const { owner, calls, setPermission } = notificationHarness();
  const listeners = new Map();
  const native = {
    currentState: "active",
    addEventListener(name, handler) {
      assert.ok(!listeners.has(name));
      listeners.set(name, handler);
      return { remove() { listeners.delete(name); } };
    },
  };
  const stop = bindNativeDeviceFocus("android", native, owner);
  await settle();
  const old = owner.getSnapshot();
  assert.equal(old.permission, "denied");
  listeners.get("blur")();
  assert.equal(owner.getSnapshot().kind, "checking");
  await owner.command(old);
  assert.equal(calls.opens, 0);
  setPermission({ granted: true });
  listeners.get("focus")();
  await settle();
  assert.equal(owner.getSnapshot().permission, "granted");
  assert.equal(calls.reads, 2);
  native.currentState = "background";
  listeners.get("change")("background");
  listeners.get("focus")();
  await settle();
  assert.equal(owner.getSnapshot().kind, "checking");
  assert.equal(calls.reads, 2);
  native.currentState = "active";
  listeners.get("change")("active");
  await settle();
  assert.equal(owner.getSnapshot().permission, "granted");
  assert.equal(calls.reads, 3);
  stop();
  assert.equal(listeners.size, 0);
  assert.equal(owner.getSnapshot().kind, "checking");
});

test("notification focus binds iOS change only and never subscribes to unsupported platforms", async () => {
  for (const platform of ["ios", "web", "windows"]) {
    const { owner, calls } = notificationHarness(platform, { granted: true, ios: { status: 2 } });
    const listeners = new Map();
    const native = {
      currentState: "active",
      addEventListener(name, handler) {
        listeners.set(name, handler);
        return { remove() { listeners.delete(name); } };
      },
    };
    const stop = bindNativeDeviceFocus(platform, native, owner);
    await settle();
    assert.deepEqual([...listeners.keys()], platform === "ios" ? ["change"] : []);
    assert.equal(calls.reads, platform === "ios" ? 1 : 0);
    stop();
    assert.equal(listeners.size, 0);
    assert.equal(owner.getSnapshot().kind, "checking");
  }
});

test("failed native subscription releases the focused owner and prior listener", async () => {
  const { owner, calls } = notificationHarness();
  const listeners = new Map();
  const native = {
    currentState: undefined,
    addEventListener(name, handler) {
      if (name === "blur") throw new Error("native subscription unavailable");
      listeners.set(name, handler);
      return { remove() { listeners.delete(name); } };
    },
  };
  assert.throws(() => bindNativeDeviceFocus("android", native, owner), /native subscription unavailable/);
  await settle();
  assert.equal(listeners.size, 0);
  assert.equal(owner.getSnapshot().kind, "checking");
  assert.deepEqual(calls, { reads: 0, opens: 0 });
});

test("an active device must not begin readiness reads before all native listeners are admitted", async () => {
  const { owner, calls } = notificationHarness();
  const listeners = new Map();
  const native = {
    currentState: "active",
    addEventListener(name, handler) {
      if (name === "blur") throw new Error("native subscription unavailable");
      listeners.set(name, handler);
      return { remove() { listeners.delete(name); } };
    },
  };
  assert.throws(() => bindNativeDeviceFocus("android", native, owner), /native subscription unavailable/);
  await settle();
  assert.deepEqual(calls, { reads: 0, opens: 0 });
  assert.equal(listeners.size, 0);
  assert.equal(owner.getSnapshot().kind, "checking");
});

test("Android active-state notifications cannot replace the distinct window focus signal", async () => {
  const { owner, calls } = notificationHarness();
  const listeners = new Map();
  const native = {
    currentState: "active",
    addEventListener(name, handler) {
      listeners.set(name, handler);
      return { remove() { listeners.delete(name); } };
    },
  };
  const stop = bindNativeDeviceFocus("android", native, owner);
  await settle();
  listeners.get("blur")();
  listeners.get("change")("active");
  await settle();
  assert.equal(owner.getSnapshot().kind, "checking");
  assert.equal(calls.reads, 1);
  listeners.get("focus")();
  await settle();
  assert.equal(owner.getSnapshot().kind, "ready");
  assert.equal(calls.reads, 2);
  stop();
});

test("Captain location and notification readiness share the same active native boundary", async () => {
  let granted = false;
  let reads = 0;
  let requests = 0;
  let settings = 0;
  const owner = createDeviceLocationController({
    getPermission: async () => { reads++; return { granted, canAskAgain: true }; },
    getServices: async () => true,
    requestPermission: async () => { requests++; },
    openSettings: async () => { settings++; },
  });
  const listeners = new Map();
  const native = {
    currentState: "background",
    addEventListener(name, handler) {
      listeners.set(name, handler);
      return { remove() { listeners.delete(name); } };
    },
  };
  const stop = bindNativeDeviceFocus("android", native, owner);
  await settle();
  assert.equal(reads, 0);
  native.currentState = "active";
  listeners.get("change")("active");
  await settle();
  const old = owner.getSnapshot();
  assert.deepEqual(old, { kind: "ready", granted: false, servicesEnabled: true, action: "request-permission" });
  listeners.get("blur")();
  await owner.command(old);
  await owner.refresh(old);
  assert.equal(owner.getSnapshot().kind, "checking");
  assert.deepEqual([reads, requests, settings], [1, 0, 0]);
  native.currentState = "background";
  listeners.get("change")("background");
  native.currentState = "active";
  listeners.get("change")("active");
  await settle();
  assert.equal(reads, 1);
  granted = true;
  listeners.get("focus")();
  await settle();
  assert.equal(owner.getSnapshot().granted, true);
  assert.deepEqual([reads, requests, settings], [2, 0, 0]);
  const retained = listeners.get("focus");
  stop();
  stop();
  retained();
  await settle();
  assert.equal(owner.getSnapshot().kind, "checking");
  assert.equal(listeners.size, 0);
  assert.equal(reads, 2);
});

test("native owner disposal failure cannot retain any subscription", () => {
  const listeners = new Map();
  const native = { currentState: "active", addEventListener(name, handler) {
    listeners.set(name, handler);
    return { remove() { listeners.delete(name); } };
  } };
  const owner = { focus() { return { setActive() {}, dispose() { throw Error("owner disposal failed"); } }; } };
  const stop = bindNativeDeviceFocus("android", native, owner);
  assert.throws(stop, /owner disposal failed/);
  assert.equal(listeners.size, 0);
});

test("native readiness uses current platform admission before event delivery", async () => {
  const { owner, calls } = notificationHarness();
  const listeners = new Map();
  const native = { currentState: "active", addEventListener(name, handler) {
    listeners.set(name, handler);
    return { remove() { listeners.delete(name); } };
  } };
  const stop = bindNativeDeviceFocus("android", native, owner);
  try {
    await settle();
    const old = owner.getSnapshot();
    native.currentState = "background";
    await owner.command(old);
    await owner.refresh(old);
    assert.equal(calls.opens, 0);
    assert.equal(calls.reads, 1);
    assert.equal(owner.getSnapshot().kind, "checking");
    listeners.get("change")("background");
    native.currentState = "active";
    listeners.get("change")("active");
    await settle();
    assert.equal(owner.getSnapshot().kind, "ready");
    assert.equal(calls.reads, 2);
  } finally { stop(); }
});

test("native permission receipt cannot publish after actual foreground loss", async () => {
  let resolve;
  const owner = createDeviceLocationController({
    getPermission: () => new Promise(done => { resolve = done; }),
    getServices: async () => true,
    requestPermission: async () => {},
    openSettings: async () => {},
  });
  const native = { currentState: "active", addEventListener() { return { remove() {} }; } };
  const stop = bindNativeDeviceFocus("android", native, owner);
  try {
    native.currentState = "background";
    resolve({ granted: true, canAskAgain: true });
    await settle();
    assert.equal(owner.getSnapshot().kind, "checking");
  } finally { stop(); }
});

test("observed native loss prevents stale permission facts and commands after a fast return", async () => {
  for (const platform of ["android", "ios"]) {
    const { owner, calls, setPermission } = notificationHarness(platform, { granted: false, ios: { status: 1 } });
    const listeners = new Map();
    const native = { currentState: "active", addEventListener(name, handler) {
      listeners.set(name, handler);
      return { remove() { listeners.delete(name); } };
    } };
    const stop = bindNativeDeviceFocus(platform, native, owner);
    try {
      await settle();
      const old = owner.getSnapshot();
      assert.equal(old.permission, "denied");
      native.currentState = "background";
      assert.equal(owner.getSnapshot().kind, "checking");
      native.currentState = "active";
      assert.equal(owner.getSnapshot().kind, "checking");
      await owner.command(old);
      assert.equal(calls.opens, 0);
      setPermission({ granted: true, ios: { status: 2 } });
      listeners.get("change")("active");
      await settle();
      assert.equal(owner.getSnapshot().permission, "granted");
      assert.notEqual(owner.getSnapshot(), old);
      assert.equal(calls.reads, 2);
    } finally { stop(); }
  }
});
