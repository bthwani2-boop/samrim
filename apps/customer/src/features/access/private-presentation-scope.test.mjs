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


test("explicit-refresh policy retires exactly once and leaves renewal to the consumer", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  t.mock.method(performance, "now", () => Date.now() - 1000);
  const entries = [], events = [];
  let visible = true;
  const lifetime = createPrivatePresentationScope(() => visible, scope => {
    entries.push(scope);
    return () => events.push("retired");
  }, { onExpired: () => events.push("expired") });
  try {
    lifetime.sync();
    assert.equal(entries[0].admitExpiry(1500), true);
    t.mock.timers.tick(500);
    assert.deepEqual(events, ["retired", "expired"]);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].isCurrent(), false);
    assert.equal(entries[0].admitExpiry(9000), false);
    t.mock.timers.tick(100);
    assert.equal(entries.length, 1);
    lifetime.sync();
    assert.equal(entries.length, 2);
    assert.equal(entries[1].admitExpiry(2000), true);
    visible = false;
    lifetime.sync();
    t.mock.timers.tick(500);
    assert.deepEqual(events, ["retired", "expired", "retired"]);
  } finally { lifetime.dispose(); }
});

test("expiry notification cannot replace a successor opened by cleanup", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  t.mock.method(performance, "now", () => Date.now() - 1000);
  const entries = [];
  let expired = 0;
  const lifetime = createPrivatePresentationScope(() => true, scope => {
    entries.push(scope);
    return () => { if (entries.length === 1) lifetime.sync(); };
  }, { onExpired: () => expired++ });
  try {
    lifetime.sync();
    assert.equal(entries[0].admitExpiry(1500), true);
    t.mock.timers.tick(500);
    assert.equal(entries.length, 2);
    assert.equal(entries[1].isCurrent(), true);
    assert.equal(expired, 0);
  } finally { lifetime.dispose(); }
});


test("candidate time validation cannot renew or revive an admitted generation", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  t.mock.method(performance, "now", () => Date.now() - 1000);
  let entry;
  const lifetime = createPrivatePresentationScope(() => true, scope => {
    entry = scope;
    return () => {};
  }, { onExpired: () => {} });
  try {
    lifetime.sync();
    const original = entry;
    assert.equal(original.admitExpiry(1500), true);
    assert.equal(lifetime.isTimeValid(2000), true);
    assert.equal(lifetime.isTimeValid(Infinity), false);
    t.mock.timers.tick(500);
    assert.equal(original.isCurrent(), false);
    assert.equal(lifetime.isTimeValid(2000), true);
    assert.equal(original.admitExpiry(2000), false);
    lifetime.sync();
    assert.notEqual(entry, original);
    assert.equal(entry.admitExpiry(2000), true);
    assert.equal(original.isCurrent(), false);
    lifetime.dispose();
    assert.equal(lifetime.isTimeValid(), false);
  } finally { lifetime.dispose(); }
});

test("a retired expiry cannot reopen a successor explicitly concealed during cleanup", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  t.mock.method(performance, "now", () => Date.now() - 1000);
  const scopes = [];
  const retired = [];
  const lifetime = createPrivatePresentationScope(() => true, scope => {
    const i = scopes.push(scope) - 1;
    return () => {
      retired.push(i);
      if (i === 0) {
        lifetime.sync();
        lifetime.hide();
      }
    };
  });
  try {
    lifetime.sync();
    assert.equal(scopes[0].admitExpiry(1500), true);
    t.mock.timers.tick(500);
    assert.deepEqual(retired, [0, 1]);
    assert.equal(scopes.length, 2);
    assert.equal(scopes[1].isCurrent(), false);
  } finally { lifetime.dispose(); }
});


test("a newer explicit hide suppresses the expired generation notification even without a replacement read", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  t.mock.method(performance, "now", () => Date.now() - 1000);
  let scope, expired = 0, stops = 0;
  const lifetime = createPrivatePresentationScope(() => true, entry => {
    scope = entry;
    return () => { stops++; lifetime.hide(); };
  }, { onExpired: () => expired++ });
  try {
    lifetime.sync();
    assert.equal(scope.admitExpiry(1500), true);
    t.mock.timers.tick(500);
    assert.equal(stops, 1);
    assert.equal(expired, 0);
    assert.equal(scope.isCurrent(), false);
    lifetime.sync();
    assert.equal(scope.isCurrent(), true);
  } finally { lifetime.dispose(); }
});

test("disposal during expiry cleanup permanently retires admission and suppresses notification", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  t.mock.method(performance, "now", () => Date.now() - 1000);
  const entries = [];
  let expired = 0;
  const lifetime = createPrivatePresentationScope(() => true, scope => {
    entries.push(scope);
    return () => { lifetime.dispose(); lifetime.sync(); };
  }, { onExpired: () => expired++ });
  lifetime.sync();
  assert.equal(entries[0].admitExpiry(1500), true);
  t.mock.timers.tick(500);
  lifetime.hide();
  lifetime.sync();
  assert.equal(entries.length, 1);
  assert.equal(expired, 0);
  assert.equal(lifetime.isTimeValid(), false);
});

test("an entry retired during start releases its delayed cleanup exactly once", () => {
  let starts = 0, stopped = 0;
  let old;
  const lifetime = createPrivatePresentationScope(() => true, scope => {
    starts++;
    if (starts === 1) {
      old = scope;
      lifetime.hide();
      lifetime.sync();
    }
    return () => stopped++;
  });
  try {
    lifetime.sync();
    assert.equal(starts, 2);
    assert.equal(stopped, 1);
    assert.equal(old.isCurrent(), false);
    assert.equal(old.admitExpiry(Date.now() + 10000), false);
  } finally { lifetime.dispose(); }
  assert.equal(stopped, 2);
});

test("foreground sync retires expired evidence even when the native timeout has not run", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  let mono = 100;
  t.mock.method(performance, "now", () => mono);
  const scopes = [], retired = [];
  let notifications = 0;
  const lifetime = createPrivatePresentationScope(() => true, scope => {
    const index = scopes.push(scope) - 1;
    return () => retired.push(index);
  }, { onExpired: () => notifications++ });
  try {
    lifetime.sync();
    assert.equal(scopes[0].admitExpiry(1500), true);
    mono += 600; // Time has passed, without dispatching the queued timer.
    assert.equal(scopes[0].isCurrent(), false);
    lifetime.sync();
    assert.deepEqual(retired, [0]);
    assert.equal(notifications, 1);
    assert.equal(scopes.length, 1);
    lifetime.sync();
    assert.equal(scopes.length, 2);
    t.mock.timers.tick(500);
    assert.deepEqual(retired, [0]);
    assert.equal(notifications, 1);
    assert.equal(scopes[1].isCurrent(), true);
  } finally { lifetime.dispose(); }
});

test("automatic renewal during sync uses the same retirement authority as timer expiry", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  let mono = 100;
  t.mock.method(performance, "now", () => mono);
  const scopes = [], retired = [];
  const lifetime = createPrivatePresentationScope(() => true, scope => {
    const index = scopes.push(scope) - 1;
    return () => { retired.push(index); if (index === 0) lifetime.hide(); };
  });
  try {
    lifetime.sync();
    assert.equal(scopes[0].admitExpiry(1500), true);
    mono += 600;
    lifetime.sync();
    assert.deepEqual(retired, [0]);
    assert.equal(scopes.length, 1);
    t.mock.timers.tick(500);
    assert.equal(scopes.length, 1);
    lifetime.sync();
    assert.equal(scopes.length, 2);
  } finally { lifetime.dispose(); }
});


test("a foreground observation superseded by hide or disposal cannot admit an initial entry", t => {
  for (const method of ["hide", "dispose"]) {
    let interrupt = true, starts = 0;
    const lifetime = createPrivatePresentationScope(() => {
      if (interrupt) { interrupt = false; lifetime[method](); }
      return true;
    }, () => { starts++; return () => {}; });
    t.after(() => lifetime.dispose());
    lifetime.sync();
    assert.equal(starts, 0, method);
    lifetime.sync();
    assert.equal(starts, method === "hide" ? 1 : 0, method);
  }
});

test("a private observation cannot authorize a retired or replaced generation", t => {
  for (const method of ["isCurrent", "admitExpiry", "isTimeValid"]) {
    for (const action of ["hide", "dispose", "replace"]) {
      let interrupt = false, entry, stops = 0;
      const lifetime = createPrivatePresentationScope(() => {
        if (interrupt) {
          interrupt = false;
          if (action === "replace") { lifetime.hide(); lifetime.sync(); }
          else lifetime[action]();
        }
        return true;
      }, scope => { entry = scope; return () => { stops++; }; });
      t.after(() => lifetime.dispose());
      lifetime.sync();
      const original = entry;
      interrupt = true;
      const cutoff = Date.now() + 60000;
      const result = method === "isTimeValid" ? lifetime.isTimeValid(cutoff) :
        method === "admitExpiry" ? original.admitExpiry(cutoff) : original.isCurrent();
      assert.equal(result, false, method + "/" + action);
      assert.equal(stops, 1);
      assert.equal(original.isCurrent(), false);
      if (action === "replace") {
        assert.notEqual(entry, original);
        assert.equal(entry.isCurrent(), true);
      }
    }
  }
});

test("a clock observation superseded during sampling cannot open or authorize a private generation", t => {
  let interrupt = false, mono = 100, starts = 0, entry;
  t.mock.method(performance, "now", () => {
    if (interrupt) { interrupt = false; lifetime.hide(); }
    return mono;
  });
  const lifetime = createPrivatePresentationScope(() => true, scope => {
    starts++; entry = scope; return () => {};
  });
  t.after(() => lifetime.dispose());
  interrupt = true;
  lifetime.sync();
  assert.equal(starts, 0);
  lifetime.sync();
  assert.equal(starts, 1);
  mono++;
  interrupt = true;
  assert.equal(entry.isCurrent(), false);
  assert.equal(entry.isCurrent(), false);
});

test("a superseded timer installation cannot conceal a successor", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  t.mock.method(performance, "now", () => Date.now() - 1000);
  const schedule = globalThis.setTimeout;
  let interrupt = false, entry, starts = 0, stops = 0;
  const lifetime = createPrivatePresentationScope(() => true, scope => {
    entry = scope; starts++; return () => { stops++; };
  });
  t.after(() => lifetime.dispose());
  t.mock.method(globalThis, "setTimeout", (fn, delay, ...args) => {
    if (interrupt) { interrupt = false; lifetime.hide(); lifetime.sync(); }
    return schedule(fn, delay, ...args);
  });
  lifetime.sync();
  const original = entry;
  interrupt = true;
  assert.equal(original.admitExpiry(1500), false);
  assert.equal(stops, 1);
  assert.equal(starts, 2);
  assert.equal(entry.admitExpiry(3000), true);
  t.mock.timers.tick(500);
  assert.equal(entry.isCurrent(), true);
  assert.equal(starts, 2);
  assert.equal(stops, 1);
});

test("a newer expiry reservation supersedes a reentrant timer replacement", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  t.mock.method(performance, "now", () => Date.now() - 1000);
  const clear = globalThis.clearTimeout;
  let interrupt = false, entry, starts = 0, stops = 0;
  const lifetime = createPrivatePresentationScope(() => true, scope => {
    entry = scope; starts++; return () => { stops++; };
  });
  t.after(() => lifetime.dispose());
  t.mock.method(globalThis, "clearTimeout", handle => {
    clear(handle);
    if (interrupt) { interrupt = false; assert.equal(entry.admitExpiry(1400), true); }
  });
  lifetime.sync();
  assert.equal(entry.admitExpiry(1900), true);
  interrupt = true;
  assert.equal(entry.admitExpiry(1600), false);
  t.mock.timers.tick(399);
  assert.equal(entry.isCurrent(), true);
  t.mock.timers.tick(1);
  assert.equal(starts, 2);
  assert.equal(stops, 1);
  t.mock.timers.tick(300);
  assert.equal(stops, 1);
});

test("a reentrant foreground withdrawal suppresses a retired expiry notification", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  t.mock.method(performance, "now", () => Date.now() - 1000);
  let interrupt = false, entry, notices = 0;
  const lifetime = createPrivatePresentationScope(() => {
    if (interrupt) { interrupt = false; lifetime.hide(); }
    return true;
  }, scope => { entry = scope; return () => {}; }, { onExpired: () => notices++ });
  t.after(() => lifetime.dispose());
  lifetime.sync();
  assert.equal(entry.admitExpiry(1500), true);
  interrupt = true;
  t.mock.timers.tick(500);
  assert.equal(notices, 0);
  assert.equal(entry.isCurrent(), false);
});
