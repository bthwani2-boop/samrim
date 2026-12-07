import assert from "node:assert/strict";
import { test } from "node:test";
import { bindRouteForeground } from "./route-foreground.ts";

function nativeState(initial = "active") {
  const handlers = new Map();
  return {
    currentState: initial,
    addEventListener(name, fn) {
      handlers.set(name, fn);
      return { remove: () => handlers.delete(name) };
    },
    emit(name, value) {
      if (name === "change") this.currentState = value;
      handlers.get(name)?.(value);
    },
    handlers,
  };
}
function record() {
  const events = [];
  let active;
  return { events, get active() { return active; }, open(check) {
    active = check;
    return {
      sync() { assert.equal(check(), true); events.push("sync"); },
      hide() { assert.equal(check(), false); events.push("hide"); },
      stop() { assert.equal(check(), false); events.push("stop"); },
    };
  } };
}
test("Android blur hides an active app, focus requires active state and cleanup rejects retained events", () => {
  const native = nativeState();
  const log = record();
  const stop = bindRouteForeground("android", native, log.open);
  const retained = native.handlers.get("focus");
  native.emit("blur");
  assert.equal(log.active(), false);
  // A repeat active-state notification is not a window focus event.
  native.emit("change", "active");
  assert.equal(log.active(), false);
  native.emit("change", "background");
  native.emit("change", "active");
  assert.equal(log.active(), false);
  native.emit("focus");
  assert.equal(log.active(), true);
  native.emit("change", "background");
  native.emit("focus");
  assert.equal(log.active(), false);
  native.emit("change", "active");
  stop();
  stop();
  retained();
  assert.deepEqual(log.events, ["sync", "hide", "hide", "hide", "hide", "sync", "hide", "hide", "sync", "stop"]);
  assert.equal(native.handlers.size, 0);
});
test("native owner work starts only after all platform listeners are installed", () => {
  const log = record();
  const native = nativeState();
  const add = native.addEventListener.bind(native);
  native.addEventListener = (name, listener) => {
    if (name === "change") {
      listener("active");
      assert.equal(log.active(), false);
      assert.deepEqual(log.events, []);
    }
    if (name === "blur") throw new Error("subscription unavailable");
    return add(name, listener);
  };
  assert.throws(() => bindRouteForeground("android", native, log.open), /subscription unavailable/);
  assert.deepEqual(log.events, ["stop"]);
  assert.equal(native.handlers.size, 0);
  assert.equal(log.active(), false);
});
test("inactive native entry and browser without DOM fail closed", () => {
  const native = nativeState("background");
  const log = record();
  const stop = bindRouteForeground("ios", native, log.open);
  native.emit("change", "active");
  stop();
  assert.deepEqual(log.events, ["hide", "sync", "stop"]);
  const missing = record();
  bindRouteForeground("web", native, missing.open)();
  assert.deepEqual(missing.events, ["hide", "stop"]);
});
test("Web uses both visibility and focus; blur and disposal invalidate the owner immediately", () => {
  const win = new EventTarget();
  const doc = new EventTarget();
  doc.visibilityState = "hidden";
  let focused = true;
  doc.hasFocus = () => focused;
  globalThis.window = win;
  globalThis.document = doc;
  try {
    const log = record();
    const stop = bindRouteForeground("web", nativeState(), log.open);
    doc.visibilityState = "visible";
    doc.dispatchEvent(new Event("visibilitychange"));
    win.dispatchEvent(new Event("blur"));
    assert.equal(log.active(), false);
    focused = false;
    doc.dispatchEvent(new Event("visibilitychange"));
    focused = true;
    win.dispatchEvent(new Event("focus"));
    stop();
    win.dispatchEvent(new Event("focus"));
    assert.deepEqual(log.events, ["hide", "sync", "hide", "hide", "sync", "stop"]);
  } finally {
    delete globalThis.window;
    delete globalThis.document;
  }
});

test("a visibility notification alone cannot revive an explicitly blurred Web route", () => {
  const win = new EventTarget(), doc = new EventTarget();
  doc.visibilityState = "visible";
  doc.hasFocus = () => true;
  globalThis.window = win;
  globalThis.document = doc;
  try {
    const log = record();
    const dispose = bindRouteForeground("web", nativeState(), log.open);
    win.dispatchEvent(new Event("blur"));
    doc.dispatchEvent(new Event("visibilitychange"));
    assert.equal(log.active(), false);
    win.dispatchEvent(new Event("focus"));
    assert.equal(log.active(), true);
    dispose();
  } finally { delete globalThis.window; delete globalThis.document; }
});

test("all native subscriptions retire even if an earlier cleanup fails", () => {
  const native = nativeState();
  const add = native.addEventListener.bind(native);
  native.addEventListener = (name, listener) => {
    const subscription = add(name, listener);
    return { remove() {
      subscription.remove();
      if (name === "change") throw Error("cleanup failed");
    } };
  };
  const log = record();
  const dispose = bindRouteForeground("android", native, log.open);
  assert.throws(dispose, /cleanup failed/);
  assert.equal(log.active(), false);
  assert.equal(native.handlers.size, 0);
  assert.equal(log.events.at(-1), "stop");
});

test("unsupported platform cannot open native work; setup and cleanup failures preserve both causes", () => {
  const native = nativeState();
  const log = record();
  bindRouteForeground("windows", native, log.open)();
  assert.deepEqual(log.events, ["hide", "stop"]);
  assert.equal(native.handlers.size, 0);
  const add = native.addEventListener.bind(native);
  native.addEventListener = (name, listener) => {
    if (name === "blur") throw Error("setup failed");
    const subscription = add(name, listener);
    return { remove() { subscription.remove(); throw Error("cleanup failed"); } };
  };
  assert.throws(() => bindRouteForeground("android", native, () => ({
    sync() { assert.fail("setup must complete"); },
    hide() { assert.fail("setup must complete"); },
    stop() { throw Error("stop failed"); },
  })), error => {
    assert.ok(error instanceof AggregateError);
    assert.match(error.errors[0].message, /setup failed/);
    assert.deepEqual(error.errors[1].errors.map(cause => cause.message), ["stop failed", "cleanup failed"]);
    return true;
  });
  assert.equal(native.handlers.size, 0);
});

test("an owner callback failure retires the admitted route and prevents retained events", () => {
  const native = nativeState("background");
  const events = [];
  const stop = bindRouteForeground("android", native, active => ({
    sync() { assert.equal(active(), true); throw Error("owner failed"); },
    hide() { events.push("hide"); },
    stop() { assert.equal(active(), false); events.push("stop"); },
  }));
  const retained = native.handlers.get("focus");
  assert.throws(() => native.emit("change", "active"), /owner failed/);
  retained();
  stop();
  assert.deepEqual(events, ["hide", "stop"]);
  assert.equal(native.handlers.size, 0);
});

test("page departure and freeze invalidate the Web route until actual restoration", () => {
  const win = new EventTarget(), doc = new EventTarget();
  doc.visibilityState = "visible";
  let focused = true;
  doc.hasFocus = () => focused;
  globalThis.window = win;
  globalThis.document = doc;
  try {
    const log = record();
    const dispose = bindRouteForeground("web", nativeState(), log.open);
    win.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: false }));
    assert.deepEqual(log.events, ["sync"]);
    win.dispatchEvent(new Event("pagehide"));
    assert.equal(log.active(), false, "pagehide invalidates even a still-visible document");
    assert.equal(log.events.at(-1), "hide");
    doc.dispatchEvent(new Event("freeze"));
    win.dispatchEvent(new Event("focus"));
    doc.dispatchEvent(new Event("visibilitychange"));
    doc.dispatchEvent(new Event("resume"));
    assert.equal(log.active(), false, "resume cannot restore a departed document");
    focused = false;
    win.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    assert.equal(log.active(), false);
    focused = true;
    win.dispatchEvent(new Event("focus"));
    assert.equal(log.active(), true);
    doc.dispatchEvent(new Event("freeze"));
    assert.equal(log.active(), false);
    win.dispatchEvent(new Event("focus"));
    assert.equal(log.active(), false);
    doc.dispatchEvent(new Event("resume"));
    assert.equal(log.active(), true);
    dispose();
    win.dispatchEvent(new Event("pageshow"));
    doc.dispatchEvent(new Event("resume"));
    assert.equal(log.active(), false);
    assert.equal(log.events.at(-1), "stop");
  } finally {
    delete globalThis.window;
    delete globalThis.document;
  }
});


test("initial foreground admission samples the platform after listener installation", () => {
  for (const platform of ["android", "ios"]) {
    for (const [before, after, expected] of [
      ["background", "active", "sync"],
      ["active", "background", "hide"],
      [null, "active", "sync"],
    ]) {
      const native = nativeState(before);
      const log = record();
      const dispose = bindRouteForeground(platform, native, active => {
        assert.equal(active(), false);
        native.currentState = after;
        return log.open(active);
      });
      assert.deepEqual(log.events, [expected], platform + " " + before + " -> " + after);
      dispose();
      assert.equal(native.handlers.size, 0);
    }
  }
  for (const [before, after, expected] of [[false, true, "sync"], [true, false, "hide"]]) {
    const win = new EventTarget(), doc = new EventTarget();
    doc.visibilityState = "visible";
    let focused = before;
    doc.hasFocus = () => focused;
    globalThis.window = win;
    globalThis.document = doc;
    try {
      const log = record();
      const dispose = bindRouteForeground("web", nativeState(), active => {
        assert.equal(active(), false);
        focused = after;
        return log.open(active);
      });
      assert.deepEqual(log.events, [expected]);
      dispose();
    } finally { delete globalThis.window; delete globalThis.document; }
  }
});

test("events received during admission cannot be erased by the initial platform snapshot", () => {
  const native = nativeState("active");
  const add = native.addEventListener.bind(native);
  native.addEventListener = (name, listener) => {
    if (name === "blur") listener();
    return add(name, listener);
  };
  const nativeLog = record();
  const stop = bindRouteForeground("android", native, nativeLog.open);
  assert.deepEqual(nativeLog.events, ["hide"]);
  native.emit("focus");
  assert.deepEqual(nativeLog.events, ["hide", "sync"]);
  stop();

  const win = new EventTarget(), doc = new EventTarget();
  doc.visibilityState = "visible";
  doc.hasFocus = () => true;
  const attach = win.addEventListener.bind(win);
  win.addEventListener = (name, listener) => {
    attach(name, listener);
    if (name === "blur") win.dispatchEvent(new Event("blur"));
  };
  globalThis.window = win;
  globalThis.document = doc;
  try {
    const log = record();
    const dispose = bindRouteForeground("web", nativeState(), log.open);
    assert.deepEqual(log.events, ["hide"]);
    doc.dispatchEvent(new Event("visibilitychange"));
    assert.equal(log.active(), false);
    win.dispatchEvent(new Event("focus"));
    assert.equal(log.active(), true);
    dispose();
  } finally { delete globalThis.window; delete globalThis.document; }
});

test("observed native loss cannot revive a retired generation before reconciliation", () => {
  for (const platform of ["android", "ios"]) {
    const native = nativeState();
    const log = record();
    const stop = bindRouteForeground(platform, native, log.open);
    try {
      native.currentState = platform === "ios" ? "inactive" : "background";
      assert.equal(log.active(), false);
      native.currentState = "active";
      assert.equal(log.active(), false, "old admission must not revive");
      assert.deepEqual(log.events, ["sync"]);
      native.emit("change", "active");
      assert.equal(log.active(), true);
      assert.deepEqual(log.events, ["sync", "hide", "sync"]);
    } finally { stop(); }
  }
});

test("observed Web visibility or focus loss cannot revive the previous generation", () => {
  for (const loss of ["visibility", "focus"]) {
    const win = new EventTarget(), doc = new EventTarget();
    doc.visibilityState = "visible";
    let focused = true;
    doc.hasFocus = () => focused;
    globalThis.window = win;
    globalThis.document = doc;
    const log = record();
    const stop = bindRouteForeground("web", nativeState(), log.open);
    try {
      if (loss === "visibility") doc.visibilityState = "hidden";
      else focused = false;
      assert.equal(log.active(), false);
      doc.visibilityState = "visible";
      focused = true;
      assert.equal(log.active(), false);
      if (loss === "visibility") doc.dispatchEvent(new Event("visibilitychange"));
      else win.dispatchEvent(new Event("focus"));
      assert.deepEqual(log.events, ["sync", "hide", "sync"]);
      assert.equal(log.active(), true);
    } finally {
      stop();
      delete globalThis.window;
      delete globalThis.document;
    }
  }
});

test("reentrant foreground event cannot reopen authority during retirement", () => {
  const native = nativeState();
  const events = [];
  let reentered = false;
  const stop = bindRouteForeground("android", native, active => ({
    sync() { assert.equal(active(), true); events.push("sync"); },
    hide() {
      assert.equal(active(), false);
      events.push("hide");
      if (!reentered) {
        reentered = true;
        native.emit("change", "active");
        assert.equal(active(), false, "cleanup has not finished");
      }
    },
    stop() { assert.equal(active(), false); },
  }));
  try {
    native.emit("change", "background");
    assert.equal(events.at(-1), "sync");
    assert.deepEqual(events, ["sync", "hide", "sync"]);
  } finally { stop(); }
});

test("loss and recovery during sync require retirement before the successor sync", () => {
  const native = nativeState();
  const events = [];
  const stop = bindRouteForeground("android", native, active => ({
    sync() {
      assert.equal(active(), true);
      events.push("sync");
      if (events.length === 1) {
        native.emit("change", "background");
        native.emit("change", "active");
        assert.equal(active(), false);
      }
    },
    hide() { assert.equal(active(), false); events.push("hide"); },
    stop() { assert.equal(active(), false); },
  }));
  try { assert.deepEqual(events, ["sync", "hide", "sync"]); }
  finally { stop(); }
});

test("a new observed denial during retirement cannot be erased by an active sample", () => {
  const native = nativeState();
  const events = [];
  let check;
  let interrupted = false;
  const stop = bindRouteForeground("android", native, active => {
    check = active;
    return {
      sync() { assert.equal(active(), true); events.push("sync"); },
      hide() {
        events.push("hide");
        if (!interrupted) {
          interrupted = true;
          native.currentState = "background";
          assert.equal(active(), false);
          native.currentState = "active";
        }
      },
      stop() {},
    };
  });
  try {
    native.currentState = "background";
    assert.equal(check(), false);
    native.emit("change", "active");
    assert.equal(check(), false);
    assert.deepEqual(events, ["sync", "hide"]);
    native.emit("change", "active");
    assert.equal(check(), true);
    assert.deepEqual(events, ["sync", "hide", "sync"]);
  } finally { stop(); }
});
