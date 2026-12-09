import assert from "node:assert/strict";
import test from "node:test";
import { acquireNativePushToken } from "./push-registration.ts";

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
