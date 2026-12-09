import assert from "node:assert/strict";
import test from "node:test";
import { withNativeRecoveryLock } from "@bthwani/recovery-lock";
import { acquireNativePushToken, bestEffortRevokePushDevice, readOrCreatePushInstallationId, readPushInstallationId } from "./push-registration.ts";

function installationStorage(id) {
  const values = new Map();
  return {
    read: async key => values.get(key) ?? null,
    write: async (key, value) => { values.set(key, value); },
    randomUUID: () => id,
    lock: (key, action, signal) => withNativeRecoveryLock("android", `${id}.${key}`, signal, action),
  };
}

test("concurrent registrations reuse the persisted installation ID and separate installations get distinct IDs", async () => {
  const first = "12345678-1234-4234-8234-123456789abc";
  const second = "abcdefab-1234-4234-8234-123456789abc";
  const storage = installationStorage(first);
  let generated = 0;
  storage.randomUUID = () => (++generated === 1 ? first : second);
  assert.deepEqual(await Promise.all([
    readOrCreatePushInstallationId(storage),
    readOrCreatePushInstallationId(storage),
  ]), [first, first]);
  assert.equal(await readOrCreatePushInstallationId(storage), first);
  assert.equal(generated, 1);
  assert.equal(await readOrCreatePushInstallationId(installationStorage(second)), second);
});

test("installation registration fails on unavailable or invalid local persistence", async () => {
  const storage = installationStorage("12345678-1234-4234-8234-123456789abc");
  await assert.rejects(readOrCreatePushInstallationId({ ...storage, write: async () => { throw new Error("unavailable"); } }), /unavailable/);
  await assert.rejects(readOrCreatePushInstallationId({ ...storage, read: async () => "android-primary" }), /Invalid stored/);
});

test("acquireNativePushToken returns null when web or permission denied, and validates native tokens", async () => {
  let called = false;
  const provider = {
    async getExpoPushTokenAsync() {
      called = true;
      return { data: "ExponentPushToken[abcdefghijklmnop]" };
    },
    async getDevicePushTokenAsync() {
      called = true;
      return { data: "fcm_native_token_1234567890" };
    },
  };

  assert.equal(await acquireNativePushToken({ platform: "web", permissionGranted: true, easProjectId: "proj-1", provider }), null);
  assert.equal(await acquireNativePushToken({ platform: "android", permissionGranted: false, easProjectId: "proj-1", provider }), null);
  assert.equal(called, false);

  const expoToken = await acquireNativePushToken({ platform: "android", permissionGranted: true, easProjectId: "proj-1", mode: "expo", provider });
  assert.deepEqual(expoToken, { platform: "android", provider: "expo", pushToken: "ExponentPushToken[abcdefghijklmnop]" });

  const fcmToken = await acquireNativePushToken({ platform: "android", permissionGranted: true, easProjectId: "proj-1", mode: "fcm", provider });
  assert.deepEqual(fcmToken, { platform: "android", provider: "fcm", pushToken: "fcm_native_token_1234567890" });
});

test("readPushInstallationId reads without creating and bestEffortRevokePushDevice never blocks logout", async () => {
  const id = "12345678-1234-4234-8234-123456789abc";
  const storage = installationStorage(id);
  assert.equal(await readPushInstallationId(storage), null);

  const revoked = [];
  assert.equal(await bestEffortRevokePushDevice({
    storage,
    revoke: async (deviceId) => { revoked.push(deviceId); },
  }), false);
  assert.equal(revoked.length, 0);

  await readOrCreatePushInstallationId(storage);
  assert.equal(await readPushInstallationId(storage), id);

  assert.equal(await bestEffortRevokePushDevice({
    storage,
    revoke: async (deviceId) => { revoked.push(deviceId); },
  }), true);
  assert.deepEqual(revoked, [id]);

  // Network/owner errors are swallowed so logout always proceeds.
  assert.equal(await bestEffortRevokePushDevice({
    storage,
    revoke: async () => { throw new Error("network down"); },
  }), false);
});
