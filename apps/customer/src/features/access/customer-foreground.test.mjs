import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { bindCustomerForeground } from "./customer-foreground.ts";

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
  const stop = bindCustomerForeground("android", native, log.open);
  const retained = native.handlers.get("focus");
  native.emit("blur");
  assert.equal(log.active(), false);
  native.emit("focus");
  native.emit("change", "background");
  native.emit("focus");
  native.emit("change", "active");
  stop();
  stop();
  retained();
  assert.deepEqual(log.events, ["sync", "hide", "sync", "hide", "hide", "sync", "stop"]);
  assert.equal(native.handlers.size, 0);
});
test("inactive native entry and browser without DOM fail closed", () => {
  const native = nativeState("background");
  const log = record();
  const stop = bindCustomerForeground("ios", native, log.open);
  native.emit("change", "active");
  stop();
  assert.deepEqual(log.events, ["hide", "sync", "stop"]);
  const missing = record();
  bindCustomerForeground("web", native, missing.open)();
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
    const stop = bindCustomerForeground("web", nativeState(), log.open);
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

test("private checkout and address renderers delegate platform foreground admission to the canonical owner", () => {
  const paths = [
    "../addresses/addresses-screen.tsx",
    "../checkout/delivery-address-review.tsx",
    "../checkout/checkout-review-form.tsx",
    "../multi-store-checkout/multi-store-checkout-screen.tsx",
  ];
  for (const path of paths) {
    const source = readFileSync(new URL(path, import.meta.url), "utf8");
    assert.match(source, /useFocusEffect\(useCallback\(\(\)\s*=>\s*\{?\s*(?:return\s+)?bindCustomerForeground\(/, path);
    assert.doesNotMatch(source, /AppState\.addEventListener|document\.addEventListener|window\.addEventListener|AppState\.currentState|document\.hasFocus/, path);
  }
});
