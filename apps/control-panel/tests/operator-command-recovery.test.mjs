import assert from "node:assert/strict";
import { test } from "node:test";
import { operatorPermissionRecovery } from "../src/features/access/operator-permission-recovery.ts";
import { captainStandingRecovery } from "../src/features/captains/captain-standing-browser.ts";
import { categoryCommands, verticalCommands } from "../src/features/catalog/catalog-command.ts";
import { storePauseRecovery } from "../src/features/operations/store-pause-recovery.ts";
import { cityPolicyRecovery } from "../src/features/policies/city-policy-command.ts";
import { deliveryPolicyRecovery } from "../src/features/policies/delivery-policy-command.ts";
import { fulfillmentPolicyRecovery } from "../src/features/policies/fulfillment-policy-command.ts";
import { registrationPolicyRecovery } from "../src/features/policies/store-registration-command.ts";

import { session } from "./operator-browser-fixture.mjs";

const actor = "operator-a", city = "sanaa", relation = "DIRECT";
const base = { operationId: "fixture-op-001", expectedVersion: 1, reason: "Reviewed policy" };
const delivery = { ...base, radiusMetres: 10000, distanceBands: [{ upToMeters: 5000, ratePerKmMinor: 100 }, { upToMeters: null, ratePerKmMinor: 200 }] };
const cases = [
  ["delivery policy", deliveryPolicyRecovery(city, actor), delivery],
  ["catalog category", categoryCommands(session(actor), "food"), { id: "root", change: { ...base, parentId: null, name: "تصنيف", active: true } }],
  ["catalog vertical", verticalCommands(session(actor)), { id: "food", change: { ...base, active: true } }],
  ["operational policy", cityPolicyRecovery(actor), { cityId: city, change: { ...base, maxPauseSeconds: 600, maxPreparationMinutes: 20 } }],
  ["fulfillment policy", fulfillmentPolicyRecovery(city, relation, actor), { ...base, allowedModes: ["CUSTOMER_PICKUP"] }],
  ["registration policy", registrationPolicyRecovery(actor), { cityId: city, relation, change: { ...base, enabled: true, termsVersion: "terms-v1", termsText: "Merchant consent" } }],
  ["store pause", storePauseRecovery(actor, "store-a"), { ...base, weekly: [{weekday: 1, opens: 540, closes: 720}], pausedUntil: null, preparationMinutes: 15 }],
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
  const original = deliveryPolicyRecovery(city, actor).retain(storage, delivery);
  assert.deepEqual(original, delivery);
  assert.deepEqual([...data.keys()], ["bthwani:delivery-policy:pending:operator-a:sanaa"]);
  assert.equal(deliveryPolicyRecovery("aden", actor).read(storage), null);
  assert.equal(deliveryPolicyRecovery(city, "operator-b").read(storage), null);
  const other = { ...delivery, operationId: "fixture-op-002" };
  effects.length = 0;
  assert.throws(() => deliveryPolicyRecovery(city, actor).retain(storage, other));
  assert.throws(() => deliveryPolicyRecovery(city, actor).clear(storage, other));
  assert.deepEqual(effects, []);
  assert.deepEqual(deliveryPolicyRecovery(city, actor).read(storage), original);
  const key = [...data.keys()][0];
  const ambiguous = data.get(key).replace('"ratePerKmMinor":100', '"ratePerKmMinor":1,"ratePerKmMinor":100');
  data.set(key, ambiguous);
  assert.throws(() => deliveryPolicyRecovery(city, actor).read(storage));
  assert.throws(() => deliveryPolicyRecovery(city, actor).retain(storage, original));
  assert.throws(() => deliveryPolicyRecovery(city, actor).clear(storage, original));
  assert.deepEqual(effects, []);
  assert.equal(data.get(key), ambiguous);
});

const originalKeys = [
  "bthwani:delivery-policy:pending:operator-a:sanaa",
  'bthwani:catalog-category:pending:["operator-a","food"]',
  'bthwani:catalog-vertical:pending:["operator-a"]',
  "bthwani:city-operational-policy:pending:operator-a",
  'bthwani:city-fulfillment-policy:pending:["operator-a","sanaa","DIRECT"]',
  "bthwani:store-registration-policy:pending:operator-a",
  'bthwani:store-pause:pending:["operator-a","store-a"]',
];

for (const [index, [name, commands, original]] of cases.entries()) {
  test(name + " preserves the original namespace and captures before synchronous storage callbacks", () => {
    const key = originalKeys[index], data = new Map(), draft = structuredClone(original);
    const command = draft.change ?? draft;
    let mutate = true, writes = 0, removals = 0;
    const storage = {
      getItem: k => {
        if (mutate) command.reason = "Changed during storage read";
        return data.get(k) ?? null;
      },
      setItem: (k, value) => { writes++; data.set(k, value); },
      removeItem: k => { removals++; data.delete(k); },
    };
    const retained = commands.retain(storage, draft);
    assert.deepEqual(retained, original);
    assert.deepEqual([...data.keys()], [key]);
    assert.equal(writes, 1);
    assert.deepEqual(commands.read(storage), original);
    assert.throws(() => commands.clear(storage, draft), /PENDING_COMMAND_CHANGED/);
    assert.throws(() => commands.retain(storage, draft), /PENDING_COMMAND_EXISTS/);
    assert.equal(writes, 1);
    assert.equal(removals, 0);
    command.reason = (original.change ?? original).reason;
    commands.clear(storage, draft);
    assert.equal(removals, 1);
    assert.equal(data.has(key), false);
    mutate = false;
    data.set(key, JSON.stringify(original));
    assert.deepEqual(commands.read(storage), original);
    assert.throws(() => commands.clear({ ...storage, removeItem: () => { throw Error("Storage unavailable"); } }, original), /Storage unavailable/);
    assert.deepEqual(commands.read(storage), original);
  });
}

for (const [name, commands, original] of cases) {
  test(name + " requires exact storage readback before returning a claim or confirming removal", () => {
    let raw = null, writes = 0, removals = 0;
    let mode = "lost";
    const storage = {
      getItem: () => raw,
      setItem: (_key, value) => {
        writes++;
        if (mode === "changed") raw = value.replace("fixture-op-001", "fixture-op-002");
        if (mode === "normal") raw = value;
        if (mode === "ack-lost") { raw = value; throw Error("Storage acknowledgement lost"); }
      },
      removeItem: () => { removals++; if (mode === "normal") raw = null; },
    };
    assert.throws(() => commands.retain(storage, original), /PENDING_COMMAND_UNCONFIRMED/);
    assert.equal(raw, null);
    mode = "changed";
    assert.throws(() => commands.retain(storage, original), /PENDING_COMMAND_UNCONFIRMED/);
    assert.match(raw, /fixture-op-002/);
    assert.throws(() => commands.retain(storage, original), /PENDING_COMMAND_EXISTS/);
    assert.equal(writes, 2);
    raw = null;
    mode = "ack-lost";
    assert.throws(() => commands.retain(storage, original), /Storage acknowledgement lost/);
    const saved = raw;
    mode = "normal";
    assert.deepEqual(commands.retain(storage, original), original);
    assert.equal(raw, saved);
    assert.equal(writes, 3, "retry must not rewrite the admitted original");
    mode = "lost";
    assert.throws(() => commands.clear(storage, original), /PENDING_COMMAND_UNCONFIRMED/);
    assert.equal(raw, saved);
    mode = "normal";
    commands.clear(storage, original);
    assert.equal(removals, 2);
    assert.equal(raw, null);
  });

  test(name + " preserves historical admitted bytes and refuses a changed storage generation", () => {
    let raw = JSON.stringify(original).replace('"operationId":', '"\\u006fperationId":');
    const historical = raw;
    const replacement = historical.replace("fixture-op-001", "fixture-op-002");
    let writes = 0, removals = 0, drift = false;
    const storage = {
      getItem: () => {
        const seen = raw;
        if (drift) { drift = false; raw = replacement; }
        return seen;
      },
      setItem: (_key, value) => { writes++; raw = value; },
      removeItem: () => { removals++; raw = null; },
    };
    assert.deepEqual(commands.retain(storage, original), original);
    assert.equal(raw, historical);
    assert.equal(writes, 0);
    drift = true;
    assert.throws(() => commands.retain(storage, original), /PENDING_COMMAND_CHANGED/);
    assert.equal(raw, replacement);
    assert.equal(writes, 0);
    raw = historical;
    drift = true;
    assert.throws(() => commands.clear(storage, original), /PENDING_COMMAND_CHANGED/);
    assert.equal(raw, replacement);
    assert.equal(removals, 0);
  });
}

const allRecovery = [
  ...cases.map(([name, commands, original]) => [name, () => commands, original]),
  ["operator permission", () => operatorPermissionRecovery("operator-original", "operator-target"),
    { permission: "operations", state: "ACTIVE", expectedVersion: 0, operationId: "fixture-op-001", reason: "Reviewed synthetic permission" }],
  ["captain standing", () => captainStandingRecovery("operator-a", "captain-1"),
    { status: "APPROVED", expectedVersion: 1, operationId: "fixture-op-001", reason: "Review verified" }],
];

for (const [name, open, original] of allRecovery) {
  test(name + " never returns a read of a replaced generation", () => {
    let raw = null, drift = false;
    const storage = {
      getItem() {
        const seen = raw;
        if (drift) { drift = false; raw = raw.replace("fixture-op-001", "fixture-op-002"); }
        return seen;
      },
      setItem(_key, next) { raw = next; },
      removeItem() { raw = null; },
    };
    open().retain(storage, original);
    drift = true;
    assert.throws(() => open().read(storage), /PENDING_COMMAND_CHANGED/);
    assert.match(raw, /fixture-op-002/);
    const current = open().read(storage);
    assert.equal((current.change ?? current).operationId, "fixture-op-002");
  });
}

test("independent recovery consumers of the same storage/key refuse reentry before a write", () => {
  const original = delivery;
  const replacement = { ...original, operationId: "fixture-op-002" };
  for (const phase of ["read", "retain", "clear"]) {
    let raw = null, writes = 0, removals = 0, armed = false;
    const open = () => deliveryPolicyRecovery(city, actor);
    const storage = {
      getItem() {
        const seen = raw;
        if (armed) {
          armed = false;
          assert.throws(() => open().retain(storage, replacement), /PENDING_COMMAND_CHANGED/);
        }
        return seen;
      },
      setItem(_key, next) { writes++; raw = next; },
      removeItem() { removals++; raw = null; },
    };
    if (phase !== "retain") open().retain(storage, original);
    const before = raw, priorWrites = writes;
    armed = true;
    assert.throws(() => phase === "read" ? open().read(storage) :
      phase === "retain" ? open().retain(storage, original) : open().clear(storage, original), /PENDING_COMMAND_CHANGED/);
    assert.equal(raw, before);
    assert.equal(writes, priorWrites);
    assert.equal(removals, 0);
    assert.deepEqual(open().read(storage), phase === "retain" ? null : original);
  }
});

test("a reentrant write acknowledgement cannot publish success or erase the admitted record", () => {
  const open = () => deliveryPolicyRecovery(city, actor);
  let raw = null, calls = 0;
  const storage = {
    getItem: () => raw,
    setItem(_key, next) {
      calls++;
      raw = next;
      assert.throws(() => open().clear(storage, delivery), /PENDING_COMMAND_CHANGED/);
    },
    removeItem() { assert.fail("unexpected erase"); },
  };
  assert.throws(() => open().retain(storage, delivery), /PENDING_COMMAND_CHANGED/);
  assert.deepEqual(open().read(storage), delivery);
  assert.deepEqual(open().retain(storage, delivery), delivery);
  assert.equal(calls, 1);
});
