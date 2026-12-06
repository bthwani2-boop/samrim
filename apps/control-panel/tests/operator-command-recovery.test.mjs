import assert from "node:assert/strict";
import { test } from "node:test";
import { categoryCommands, verticalCommands } from "../src/features/catalog/catalog-command.ts";
import { clearPendingCityPolicy, readPendingCityPolicy, savePendingCityPolicy } from "../src/features/policies/city-policy-command.ts";
import { clearPendingDeliveryPolicy, readPendingDeliveryPolicy, savePendingDeliveryPolicy } from "../src/features/policies/delivery-policy-command.ts";
import { clearPendingFulfillment, readPendingFulfillment, savePendingFulfillment } from "../src/features/policies/fulfillment-policy-command.ts";
import { clearPendingRegistrationPolicy, readPendingRegistrationPolicy, savePendingRegistrationPolicy } from "../src/features/policies/store-registration-command.ts";

import { session } from "./operator-browser-fixture.mjs";

const actor = "operator-a", city = "sanaa", relation = "DIRECT";
const base = { operationId: "fixture-op-001", expectedVersion: 1, reason: "Reviewed policy" };
const delivery = { ...base, radiusMetres: 10000, distanceBands: [{ upToMeters: 5000, ratePerKmMinor: 100 }, { upToMeters: null, ratePerKmMinor: 200 }] };
const cases = [
  ["delivery policy", {
    read: s => readPendingDeliveryPolicy(s, city, actor),
    retain: (s, v) => savePendingDeliveryPolicy(s, city, actor, v),
    clear: (s, v) => clearPendingDeliveryPolicy(s, city, actor, v),
  }, delivery],
  ["catalog category", categoryCommands(session(actor), "food"), { id: "root", change: { ...base, parentId: null, name: "تصنيف", active: true } }],
  ["catalog vertical", verticalCommands(session(actor)), { id: "food", change: { ...base, active: true } }],
  ["operational policy", {
    read: s => readPendingCityPolicy(s, actor),
    retain: (s, v) => savePendingCityPolicy(s, actor, v),
    clear: (s, v) => clearPendingCityPolicy(s, actor, v),
  }, { cityId: city, change: { ...base, maxPauseSeconds: 600, maxPreparationMinutes: 20 } }],
  ["fulfillment policy", {
    read: s => readPendingFulfillment(s, city, relation, actor),
    retain: (s, v) => savePendingFulfillment(s, city, relation, actor, v),
    clear: (s, v) => clearPendingFulfillment(s, city, relation, actor, v),
  }, { ...base, allowedModes: ["CUSTOMER_PICKUP"] }],
  ["registration policy", {
    read: s => readPendingRegistrationPolicy(s, actor),
    retain: (s, v) => savePendingRegistrationPolicy(s, actor, v),
    clear: (s, v) => clearPendingRegistrationPolicy(s, actor, v),
  }, { cityId: city, relation, change: { ...base, enabled: true, termsVersion: "terms-v1", termsText: "Merchant consent" } }],
];

for (const [name, commands, input] of cases) {
  test(name + " rejects lossy recovery before reading, replacing or clearing an original command", () => {
    let raw = null;
    const effects = [];
    const storage = {
      getItem: () => raw,
      setItem: (_key, value) => { effects.push("write"); raw = value; },
      removeItem: () => { effects.push("remove"); raw = null; },
    };
    commands.retain(storage, input);
    const valid = raw;
    assert.deepEqual(commands.read(storage), input);
    effects.length = 0;
    for (const invalid of [
      valid.replace('"operationId":', '"operationId":"different-op", "operationId":'),
      valid.replace('"operationId":', '"\\u006fperationId":"different-op", "operationId":'),
      valid.replace('"expectedVersion":1', '"expectedVersion":1.00000000000000001'),
      valid.replace('"expectedVersion":1', '"expectedVersion":0.99999999999999999'),
      valid + " {}",
    ]) {
      assert.notEqual(invalid, valid);
      raw = invalid;
      assert.throws(() => commands.read(storage), name + ": read");
      assert.throws(() => commands.retain(storage, input), name + ": retain");
      assert.throws(() => commands.clear(storage, input), name + ": clear");
      assert.equal(raw, invalid);
      assert.deepEqual(effects, []);
    }
    raw = valid.replace('"operationId":', '"\\u006fperationId":');
    assert.deepEqual(commands.read(storage), input);
    commands.clear(storage, input);
    assert.equal(raw, null);
  });
}

test("delivery recovery never overwrites or clears another command and retains scope", () => {
  const data = new Map(), effects = [];
  const storage = {
    getItem: k => data.get(k) ?? null,
    setItem: (k, v) => { effects.push("write"); data.set(k, v); },
    removeItem: k => { effects.push("remove"); data.delete(k); },
  };
  const original = savePendingDeliveryPolicy(storage, city, actor, delivery);
  assert.deepEqual(original, delivery);
  assert.deepEqual([...data.keys()], ["bthwani:delivery-policy:pending:operator-a:sanaa"]);
  assert.equal(readPendingDeliveryPolicy(storage, "aden", actor), null);
  assert.equal(readPendingDeliveryPolicy(storage, city, "operator-b"), null);
  const other = { ...delivery, operationId: "fixture-op-002" };
  effects.length = 0;
  assert.throws(() => savePendingDeliveryPolicy(storage, city, actor, other));
  assert.throws(() => clearPendingDeliveryPolicy(storage, city, actor, other));
  assert.deepEqual(effects, []);
  assert.deepEqual(readPendingDeliveryPolicy(storage, city, actor), original);
  const key = [...data.keys()][0];
  const ambiguous = data.get(key).replace('"ratePerKmMinor":100', '"ratePerKmMinor":1,"ratePerKmMinor":100');
  data.set(key, ambiguous);
  assert.throws(() => readPendingDeliveryPolicy(storage, city, actor));
  assert.throws(() => savePendingDeliveryPolicy(storage, city, actor, original));
  assert.throws(() => clearPendingDeliveryPolicy(storage, city, actor, original));
  assert.deepEqual(effects, []);
  assert.equal(data.get(key), ambiguous);
});
