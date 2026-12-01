import assert from "node:assert/strict";
import { test } from "node:test";
import { createDeviceNotificationController } from "./index.ts";
import { bindDeviceNotificationFocus } from "./notification-focus.ts";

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
  const stop = bindDeviceNotificationFocus("android", native, owner);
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
    const stop = bindDeviceNotificationFocus(platform, native, owner);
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
  assert.throws(() => bindDeviceNotificationFocus("android", native, owner), /native subscription unavailable/);
  await settle();
  assert.equal(listeners.size, 0);
  assert.equal(owner.getSnapshot().kind, "checking");
  assert.deepEqual(calls, { reads: 0, opens: 0 });
});
