import assert from "node:assert/strict";
import { test } from "node:test";
import { createAddressLocationSelection, parseDraftCoordinates } from "./address-location-selection.ts";

const saved = { latitude: 12.8, longitude: 45.03 };
const next = { latitude: 15.3, longitude: 44.2 };

test("draft coordinate admission does not turn empty inputs into zero", () => {
  assert.deepEqual(parseDraftCoordinates("0", "0"), { latitude: 0, longitude: 0 });
  assert.deepEqual(parseDraftCoordinates(" 12.8 ", "45.03"), saved);
  for (const [lat, lng] of [["", "0"], ["0", " "], ["NaN", "2"], ["91", "0"], ["0", "181"], ["-Infinity", "0"]]) {
    assert.equal(parseDraftCoordinates(lat, lng), null);
  }
});

test("saved pin is immediately selected and requires explicit confirmation", () => {
  const model = createAddressLocationSelection(saved);
  const detach = model.attach();
  const state = model.getSnapshot();
  assert.deepEqual(state, { kind: "selected", pin: saved });
  assert.deepEqual(model.confirm(state), saved);
  detach();
  assert.equal(model.confirm(state), null);
});

test("manual choice supersedes an in-flight location request and stale confirmation", () => {
  const model = createAddressLocationSelection(saved);
  const detach = model.attach();
  const old = model.getSnapshot();
  const attempt = model.begin("timeout");
  assert.ok(attempt);
  assert.equal(model.begin("timeout"), null);
  assert.equal(model.confirm(old), null);
  assert.equal(model.choose(next), true);
  assert.equal(model.resolve(attempt, saved, "invalid"), false);
  model.fail(attempt, "late");
  assert.deepEqual(model.confirm(model.getSnapshot()), next);
  assert.equal(model.choose({latitude: 91, longitude: 0}), false);
  detach();
});

test("timeout, invalid fix, failure, retry and detach invalidate their own attempts", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const model = createAddressLocationSelection(null);
  const detach = model.attach();
  assert.deepEqual(model.getSnapshot(), {kind: "idle"});
  const a = model.begin("timeout");
  t.mock.timers.tick(15000);
  assert.deepEqual(model.getSnapshot(), {kind: "failed", message: "timeout"});
  assert.equal(model.resolve(a, saved, "invalid"), false);
  const b = model.begin("timeout");
  assert.equal(model.resolve(b, {latitude: NaN, longitude: 0}, "invalid"), false);
  assert.deepEqual(model.getSnapshot(), {kind: "failed", message: "invalid"});
  const c = model.begin("timeout");
  model.fail(c, "permission");
  assert.deepEqual(model.getSnapshot(), {kind: "failed", message: "permission"});
  const d = model.begin("timeout");
  assert.equal(model.resolve(d, saved, "invalid"), true);
  assert.deepEqual(model.confirm(model.getSnapshot()), saved);
  const e = model.begin("timeout");
  detach();
  assert.equal(model.resolve(e, next, "invalid"), false);
  assert.equal(model.begin("timeout"), null);
  const again = model.attach();
  assert.deepEqual(model.getSnapshot(), {kind: "idle"});
  again();
});

test("subscribers receive selection changes and can unsubscribe", () => {
  const model = createAddressLocationSelection({ latitude: 91, longitude: 0 });
  const detach = model.attach();
  const states = [];
  const unsubscribe = model.subscribe(() => states.push(model.getSnapshot()));
  assert.equal(model.choose(saved), true);
  unsubscribe();
  assert.equal(model.choose(next), true);
  assert.deepEqual(states, [{ kind: "selected", pin: saved }]);
  detach();
});
