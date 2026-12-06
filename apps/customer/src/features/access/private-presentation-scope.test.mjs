import assert from "node:assert/strict";
import { test } from "node:test";
import { createPrivatePresentationScope } from "./private-presentation-scope.ts";

test("private presentation lifetime hides and cancels at the earliest owner expiry before renewing", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  t.mock.method(performance, "now", () => Date.now() - 1000);
  let visible = false;
  const scopes = [];
  const stopped = [];
  const lifetime = createPrivatePresentationScope(() => visible, scope => {
    const index = scopes.push(scope) - 1;
    return () => stopped.push(index);
  });
  lifetime.sync();
  assert.equal(scopes.length, 0);
  visible = true;
  lifetime.sync();
  lifetime.sync();
  const first = scopes[0];
  assert.equal(first.isCurrent(), true);
  assert.equal(first.admitExpiry(2000), true);
  assert.equal(first.admitExpiry(1600), true);
  assert.equal(first.admitExpiry(2500), true);
  t.mock.timers.tick(599);
  assert.equal(first.isCurrent(), true);
  t.mock.timers.tick(1);
  assert.deepEqual(stopped, [0]);
  assert.equal(scopes.length, 2);
  assert.equal(first.isCurrent(), false);
  assert.equal(first.admitExpiry(9000), false);
  const next = scopes[1];
  assert.equal(next.admitExpiry(2400), true);
  visible = false;
  lifetime.sync();
  assert.equal(next.isCurrent(), false);
  assert.deepEqual(stopped, [0, 1]);
  t.mock.timers.tick(1000);
  assert.equal(scopes.length, 2);
  visible = true;
  lifetime.sync();
  assert.equal(scopes.length, 3);
  const last = scopes[2];
  assert.equal(last.admitExpiry(2700), true);
  lifetime.dispose();
  assert.equal(last.isCurrent(), false);
  t.mock.timers.tick(1000);
  lifetime.sync();
  assert.deepEqual(stopped, [0, 1, 2]);
  assert.equal(scopes.length, 3);
});

test("expired or hidden receipts cannot publish a private snapshot", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  t.mock.method(performance, "now", () => Date.now() - 1000);
  let visible = true;
  const scopes = [];
  let stopped = 0;
  const lifetime = createPrivatePresentationScope(() => visible, scope => {
    scopes.push(scope);
    return () => { stopped++; };
  });
  lifetime.sync();
  assert.equal(scopes[0].admitExpiry(999), false);
  assert.equal(scopes[0].isCurrent(), false);
  t.mock.timers.tick(1);
  assert.equal(stopped, 1);
  assert.equal(scopes.length, 2);
  visible = false;
  assert.equal(scopes[1].admitExpiry(3000), false);
  assert.equal(stopped, 2);
  visible = true;
  lifetime.sync();
  assert.equal(scopes[2].admitExpiry(NaN), false);
  assert.equal(stopped, 3);
  lifetime.dispose();
});

test("private presentation cannot regain expired evidence on clock rollback before its timer fires", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  let mono = 100;
  t.mock.method(performance, "now", () => mono);
  const scopes = [];
  const lifetime = createPrivatePresentationScope(() => true, scope => {
    scopes.push(scope);
    return () => {};
  });
  try {
    lifetime.sync();
    const first = scopes[0];
    assert.equal(first.admitExpiry(1500), true);
    mono += 600;
    t.mock.timers.setTime(1600);
    assert.equal(first.isCurrent(), false);
    t.mock.timers.setTime(500);
    assert.equal(first.isCurrent(), false);
    assert.equal(first.admitExpiry(3000), false);
  } finally { lifetime.dispose(); }
});

test("invalid Identity time never opens or renews a private presentation entry", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  let mono = NaN;
  t.mock.method(performance, "now", () => mono);
  let starts = 0;
  const scope = createPrivatePresentationScope(() => true, () => { starts++; return () => {}; });
  scope.sync();
  assert.equal(starts, 0);
  mono = 100;
  scope.sync();
  assert.equal(starts, 0);
  scope.dispose();
});

test("an invalidated Identity clock retires evidence without starting another owner read", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  let mono = 100;
  t.mock.method(performance, "now", () => mono);
  const entries = [];
  let stopped = 0;
  const scope = createPrivatePresentationScope(() => true, entry => {
    entries.push(entry);
    return () => { stopped++; };
  });
  try {
    scope.sync();
    assert.equal(entries[0].admitExpiry(1500), true);
    mono = 99;
    t.mock.timers.tick(500);
    assert.equal(stopped, 1);
    assert.equal(entries.length, 1);
    mono = 200;
    scope.sync();
    assert.equal(entries.length, 1);
  } finally { scope.dispose(); }
});
