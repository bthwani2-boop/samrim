import assert from "node:assert/strict";
import { test } from "node:test";
import { createAddressLocationSelection, LOCATION_DEADLINE_MS, parseDraftCoordinates } from "./address-location-selection.ts";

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
  const model = createAddressLocationSelection(saved, () => true);
  const detach = model.attach();
  const state = model.getSnapshot();
  assert.deepEqual(state, { kind: "selected", pin: saved });
  assert.deepEqual(model.confirm(state), saved);
  detach();
  assert.equal(model.confirm(state), null);
});

test("manual choice supersedes an in-flight location request and stale confirmation", () => {
  const model = createAddressLocationSelection(saved, () => true);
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
  const model = createAddressLocationSelection(null, () => true);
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
  const model = createAddressLocationSelection({ latitude: 91, longitude: 0 }, () => true);
  const detach = model.attach();
  const states = [];
  const unsubscribe = model.subscribe(() => states.push(model.getSnapshot()));
  assert.equal(model.choose(saved), true);
  unsubscribe();
  assert.equal(model.choose(next), true);
  assert.deepEqual(states, [{ kind: "selected", pin: saved }]);
  detach();
});

test("elapsed location requests cannot publish a GPS fix or dispatch the next step before the timer runs", (t) => {
  let now = 100;
  t.mock.method(performance, "now", () => now);
  const model = createAddressLocationSelection(null, () => true);
  const detach = model.attach();
  const first = model.begin("timeout");
  assert.ok(first);
  now += LOCATION_DEADLINE_MS;
  assert.equal(model.resolve(first, saved, "invalid"), false);
  assert.deepEqual(model.getSnapshot(), { kind: "failed", message: "timeout" });
  const second = model.begin("timeout");
  assert.ok(second);
  now += LOCATION_DEADLINE_MS;
  assert.equal(model.isCurrent(second), false);
  assert.deepEqual(model.getSnapshot(), { kind: "failed", message: "timeout" });
  detach();
});

test("each visit owns its location requests, cleanup and confirmation", () => {
  const model = createAddressLocationSelection(saved, () => true);
  const staleCleanup = model.attach();
  const staleSelection = model.getSnapshot();
  const staleAttempt = model.begin("timeout");
  const cleanup = model.attach();
  try {
    assert.equal(model.resolve(staleAttempt, next, "invalid"), false);
    assert.equal(model.confirm(staleSelection), null);
    staleCleanup();
    assert.deepEqual(model.confirm(model.getSnapshot()), saved);
  } finally {
    cleanup();
  }
});

test("coordinates stay identical to the reviewed immutable snapshot", () => {
  const input = { ...saved };
  const model = createAddressLocationSelection(input, () => true);
  const detach = model.attach();
  try {
    input.latitude = 0;
    assert.deepEqual(model.confirm(model.getSnapshot()), saved);
    const edited = { ...next };
    assert.equal(model.choose(edited), true);
    edited.longitude = 0;
    const snapshot = model.getSnapshot();
    assert.ok(Object.isFrozen(snapshot));
    assert.ok(Object.isFrozen(snapshot.pin));
    assert.deepEqual(model.confirm(snapshot), next);
  } finally {
    detach();
  }
});

test("a synchronous subscriber can retire a visit before provider dispatch or map animation", () => {
  const model = createAddressLocationSelection(null, () => true);
  const detach = model.attach();
  const unsubscribe = model.subscribe(() => {
    if (model.getSnapshot().kind === "locating") detach();
  });
  assert.equal(model.begin("timeout"), null);
  unsubscribe();
  const cleanup = model.attach();
  const attempt = model.begin("timeout");
  const unsubscribeNext = model.subscribe(() => {
    if (model.getSnapshot().kind === "selected") cleanup();
  });
  assert.equal(model.resolve(attempt, saved, "invalid"), false);
  unsubscribeNext();
});

test("coordinates accept Arabic decimal entry and copied signed coordinates", () => {
  assert.deepEqual(parseDraftCoordinates("١٥٫٣", "٤٤٫٢"), next);
  assert.deepEqual(parseDraftCoordinates("۱۵٫۳", "۴۴٫۲"), next);
  assert.deepEqual(parseDraftCoordinates("\u061c-١٥٫٣", "−٤٤٫٢"), { latitude: -15.3, longitude: -44.2 });
  assert.deepEqual(parseDraftCoordinates(String(1e-7), ".5"), { latitude: 1e-7, longitude: 0.5 });
});

test("address drafts reject radix literals, grouping, partial decimals and embedded direction marks", () => {
  for (const latitude of ["0x10", "0b10", "0o10", "١٬٢", "1,2", "١٫٢.٣", "١\u061c٢", "1e", "."]) {
    assert.equal(parseDraftCoordinates(latitude, "0"), null, latitude);
  }
  assert.equal(parseDraftCoordinates("٠", "١٨١"), null);
});

test("a corrupt initial device clock cannot start a location provider", t => {
  let now = 100;
  t.mock.method(performance, "now", () => now);
  const model = createAddressLocationSelection(null, () => true);
  const detach = model.attach();
  try {
    for (const invalid of [NaN, Infinity, -Infinity, -1]) {
      now = invalid;
      assert.equal(model.begin("timeout"), null);
      assert.deepEqual(model.getSnapshot(), { kind: "failed", message: "timeout" });
    }
    now = 100;
    assert.ok(model.begin("timeout"));
  } finally { detach(); }
});

test("a regressing device clock cannot admit another GPS step or position", t => {
  let now = 100;
  t.mock.method(performance, "now", () => now);
  const model = createAddressLocationSelection(null, () => true);
  const detach = model.attach();
  try {
    for (const invalid of [149, NaN, Infinity, -Infinity]) {
      now = 100;
      const attempt = model.begin("timeout");
      assert.ok(attempt);
      now = 150;
      assert.equal(model.isCurrent(attempt), true);
      now = invalid;
      assert.equal(model.resolve(attempt, saved, "invalid"), false);
      assert.deepEqual(model.getSnapshot(), { kind: "failed", message: "timeout" });
      now = 200;
      assert.equal(model.isCurrent(attempt), false);
    }
  } finally { detach(); }
});

test("an editor loses the original foreground authority before React unmount or native completion", () => {
  let admitted = true;
  const model = createAddressLocationSelection(saved, () => admitted);
  const detach = model.attach();
  try {
    const original = model.getSnapshot();
    const attempt = model.begin("timeout");
    assert.ok(attempt);
    admitted = false;
    assert.equal(model.isCurrent(attempt), false);
    assert.equal(model.resolve(attempt, next, "invalid"), false);
    assert.equal(model.choose(next), false);
    assert.equal(model.confirm(original), null);
    assert.deepEqual(model.getSnapshot(), { kind: "idle" });
    admitted = true;
    assert.equal(model.begin("timeout"), null);
    assert.equal(model.choose(next), false);
    assert.equal(model.confirm(model.getSnapshot()), null);
  } finally { detach(); }
});

test("a concealed or unavailable parent never exposes a saved pin or starts a provider", () => {
  let admitted=false;
  const model=createAddressLocationSelection(saved,()=>{if(!admitted)throw Error("closed");return true;});
  assert.deepEqual(model.getSnapshot(),{kind:"idle"});
  const detach=model.attach();
  assert.equal(model.begin("timeout"),null);
  assert.deepEqual(model.getSnapshot(),{kind:"idle"});
  admitted=true;
  assert.equal(model.choose(next),false);
  assert.equal(model.confirm(model.getSnapshot()),null);
  detach();
});
