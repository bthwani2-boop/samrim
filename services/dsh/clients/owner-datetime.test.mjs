import assert from "node:assert/strict";
import { test } from "node:test";
import {
  confirmStoreOperationalResult, isCityDeliveryPolicy, isCityFulfillmentPolicy,
  isCityStoreOperationalPolicyHistoryPage, isOperatorCaptainInterest,
  isOperatorStoreRegistrationPolicy, isStoreRegistrationPolicyHistoryPage,
  parseStoreOperationalAvailability, updateStoreOperationalAvailability, validStoreOperationalChange,
} from "./index.ts";
import { isDateTime } from "./owner-datetime.ts";

const valid = ["2000-02-29T23:59:59.123456789Z", "2024-02-29T00:00:00+03:00",
  "2026-01-01T00:00:00-05:30", "2026-04-30T23:59:59+23:59", "2026-12-31T00:00:00.123456789012Z"];
const invalid = ["2099-02-30T12:00:00Z", "2099-02-28T24:00:00Z", "2100-02-29T01:00:00+03:00",
  "1900-02-29T00:00:00Z", "2026-04-31T12:00:00-05:30", "2026-00-01T00:00:00Z", "2026-13-01T00:00:00Z",
  "2026-01-00T00:00:00Z", "2026-01-01T00:60:00Z", "2026-01-01T00:00:60Z", "2026-01-01T00:00:00+24:00",
  "2026-01-01T00:00:00+03:60", "2026-01-01T00:00:00", "2026-01-01T00:00:00.Z", "2026-01-01T00:00:00Z\n", "", null, 0, []];
const city = "sanaa", relation = "DIRECT", actor = "synthetic-operator", store = "store-fixture";
const change = { operationId: "fixture-pause-01", expectedVersion: 1, weekly: [],
  preparationMinutes: 5, reason: "Reviewed schedule" };

function availability(pausedUntil) {
  return { storeId: store, timezone: "Asia/Aden", weekly: [],
    preparationMinutes: 5, version: 2, actingActorId: actor, reason: "Reviewed schedule", pausedUntil };
}
function consumers(stamp) {
  const operational = { cityId: city, version: 2, maxPauseSeconds: 900,
    maxPreparationMinutes: 30, changedByActor: actor, changeReason: "Reviewed limits", updatedAt: stamp };
  const history = { version: 2, enabled: true, termsVersion: "terms-v1",
    changedByActor: actor, changeReason: "Reviewed terms", updatedAt: stamp };
  return [
    isCityDeliveryPolicy({ cityId: city, version: 2, radiusMetres: 2000, updatedAt: stamp }, city),
    isCityFulfillmentPolicy({ cityId: city, relation, version: 2, allowedModes: ["CUSTOMER_PICKUP"],
      changedByActor: actor, reason: "Reviewed modes", updatedAt: stamp }, city, relation),
    isCityStoreOperationalPolicyHistoryPage({ cityId: city, entries: [operational] }, city, 20),
    isOperatorStoreRegistrationPolicy({ ...history, cityId: city, relation, termsText: "Fixture terms" }, city, relation),
    isStoreRegistrationPolicyHistoryPage({ cityId: city, relation, entries: [history] }, city, relation),
    isOperatorCaptainInterest({ name: "Test Captain", phone: "771234567", city: "Sanaa", district: "Test District",
      vehicleType: "MOTORCYCLE", plateRegistered: true, phoneType: "SMART", experienced: false,
      id: 13, contacted: false, createdAt: stamp }),
  ];
}

test("valid owner Gregorian timestamps retain wire precision across the shared consumers", () => {
  for (const stamp of valid) {
    assert.equal(isDateTime(stamp), true, stamp);
    assert.deepEqual(consumers(stamp), Array(6).fill(true), stamp);
    assert.equal(validStoreOperationalChange({ ...change, pausedUntil: stamp }), true);
    assert.equal(confirmStoreOperationalResult({ availability: availability(stamp), replay: true }, store, { ...change, pausedUntil: stamp }).availability.pausedUntil, stamp);
    if (stamp === valid[0] || stamp === valid.at(-1)) {
      assert.throws(() => parseStoreOperationalAvailability(availability(stamp), store), { code: "OWNER_RESPONSE_INVALID" });
      assert.throws(() => confirmStoreOperationalResult({ availability: availability(stamp), replay: false }, store, { ...change, pausedUntil: stamp }), { code: "OPERATION_RESULT_UNKNOWN" });
    } else {
      assert.equal(parseStoreOperationalAvailability(availability(stamp), store).pausedUntil, stamp);
      assert.equal(confirmStoreOperationalResult({ availability: availability(stamp), replay: false }, store, { ...change, pausedUntil: stamp }).availability.pausedUntil, stamp);
    }
  }
  assert.equal(validStoreOperationalChange({ ...change, pausedUntil: null }), true);
});

test("impossible calendar and clock values are rejected across the shared readback consumers", () => {
  for (const stamp of invalid) {
    assert.equal(isDateTime(stamp), false, JSON.stringify(stamp));
    assert.deepEqual(consumers(stamp), Array(6).fill(false), JSON.stringify(stamp));
    if (stamp !== null) assert.equal(validStoreOperationalChange({ ...change, pausedUntil: stamp }), false);
    assert.throws(() => parseStoreOperationalAvailability(availability(stamp), store), { code: "OWNER_RESPONSE_INVALID" });
    assert.throws(() => confirmStoreOperationalResult({ availability: availability(stamp), replay: false }, store, change),
      { code: "OPERATION_RESULT_UNKNOWN" });
  }
});

test("invalid pause timestamps never dispatch a Store mutation", async t => {
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("invalid timestamp dispatched"));
  for (const stamp of invalid.filter(value => value !== null)) {
    await assert.rejects(updateStoreOperationalAvailability("http://127.0.0.1:3202", store, Buffer.alloc(32, 7).toString("base64url"),
      { ...change, pausedUntil: stamp }), { code: "INVALID_OPERATIONAL_CHANGE" });
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("Store availability preserves wire precision and checks storage precision without rescanning zero runs", () => {
  const zeroes = "0".repeat(32768);
  const stored = "2026-12-03T12:30:00.123456" + zeroes + "Z";
  const historical = "2026-12-03T12:30:00.123456" + zeroes + "1Z";
  assert.equal(parseStoreOperationalAvailability(availability(stored), store).pausedUntil, stored);
  assert.equal(confirmStoreOperationalResult({ availability: availability(historical), replay: true }, store, { ...change, pausedUntil: historical }).availability.pausedUntil, historical);
  assert.throws(() => parseStoreOperationalAvailability(availability(historical), store), { code: "OWNER_RESPONSE_INVALID" });
  assert.throws(() => confirmStoreOperationalResult({ availability: availability(historical), replay: false }, store, { ...change, pausedUntil: historical }), { code: "OPERATION_RESULT_UNKNOWN" });
});
