import assert from "node:assert/strict";
import test from "node:test";
import { DshPublicError } from "./owner-error.ts";
import {
  parsePushDeviceReceipt,
  parsePushDeviceRevocation,
  validPushDeviceId,
  validPushToken,
} from "./push-devices.ts";

test("push device validators and parsers enforce exact actor, role, provider, and token bounds", () => {
  assert.equal(validPushDeviceId("device-android-01"), true);
  assert.equal(validPushDeviceId("short"), false);
  assert.equal(validPushToken("expo", "ExponentPushToken[abcdefghijklmnop]"), true);
  assert.equal(validPushToken("expo", "not-an-expo-token-123456"), false);
  assert.equal(validPushToken("fcm", "fcm_token_value_1234567890"), true);
  assert.equal(validPushToken("fcm", "short"), false);

  const expected = {
    actorId: "cap-1",
    role: "captain",
    deviceId: "device-android-01",
    platform: "android",
    provider: "expo",
  };
  const receipt = parsePushDeviceReceipt({ ...expected, active: true }, expected);
  assert.equal(receipt.active, true);
  assert.throws(() => parsePushDeviceReceipt({ ...expected, active: false }, expected), DshPublicError);

  const revoked = parsePushDeviceRevocation({ actorId: "cap-1", role: "captain", deviceId: "device-android-01", active: false }, expected);
  assert.equal(revoked.active, false);
  assert.throws(() => parsePushDeviceRevocation({ actorId: "cap-2", role: "captain", deviceId: "device-android-01", active: false }, expected), DshPublicError);
});
