import assert from "node:assert/strict";
import test from "node:test";
import { notifyOperatorSessionChanged } from "./operator-browser-session.ts";
import { observeOperatorWorkspace } from "./operator-workspace-lifecycle.ts";

const headers = { "Cache-Control": "private, no-store, max-age=0" };
const expires = (ms = 120_000) => new Date(Date.now() + ms).toISOString();
const principal = (sessionExpiresAt = expires()) => ({
  actorId: "operator-a", sessionExpiresAt, grants: ["finance"], originalOperator: false,
});
const receipt = (session = principal()) =>
  Response.json({ authenticated: true, role: "operator", ...session }, { headers });
const denied = () => Response.json({ code: "UNAUTHORIZED" }, { status: 401, headers });
const unavailable = () => Response.json({ code: "OWNER_UNAVAILABLE" }, { status: 503, headers });

async function until(condition) {
  const stop = performance.now() + 4000;
  while (!condition()) {
    assert.ok(performance.now() < stop, "native session verification did not settle");
    await new Promise(resolve => setImmediate(resolve));
  }
}

function harness(t, initial = "hidden", expected = principal()) {
  const window = new EventTarget();
  const document = new EventTarget();
  document.visibilityState = initial;
  let focused = false;
  document.hasFocus = () => focused;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "/api/auth/session");
    assert.equal(init.method, "GET");
    assert.equal(init.credentials, "same-origin");
    assert.equal((await navigator.locks.query()).held.some(lock => lock.name === "bthwani-operator-session"), true);
    calls++;
    assert.ok(replies.length, "unexpected owner request");
    return await replies.shift();
  });
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "window", { configurable: true, value: window });
  Object.defineProperty(globalThis, "document", { configurable: true, value: document });
  const states = [], replies = [];
  let calls = 0, invalidations = 0, signingOut = false;
  let dispose;
  t.after(() => {
    dispose?.();
    for (const [name, descriptor] of [["window", previousWindow], ["document", previousDocument]]) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  });
  return {
    window, document, states, replies,
    get calls() { return calls; },
    get invalidations() { return invalidations; },
    start() { dispose = observeOperatorWorkspace(expected, state => states.push(state), () => signingOut, () => invalidations++); },
    stop() { dispose?.(); },
    signOut() { signingOut = true; },
    setFocused(value) { focused = value; },
    visibility(value) { document.visibilityState = value; document.dispatchEvent(new Event("visibilitychange")); },
  };
}

test("a hidden but authenticated workspace verifies on entry and ordinary tab hiding does not withdraw it", async t => {
  const h = harness(t);
  h.replies.push(receipt(), receipt());
  h.start();
  await until(() => h.states.at(-1) === "verified");
  assert.equal(h.calls, 1);
  h.visibility("visible");
  await until(() => h.calls === 2 && h.states.at(-1) === "verified");
  const before = h.states.slice();
  h.visibility("hidden");
  assert.deepEqual(h.states, before);
  assert.equal(h.invalidations, 0);
});

test("hidden workspaces do not poll and still withdraw expired owner evidence; explicit focus restores it", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });
  const expected = principal(expires(60_000));
  const h = harness(t, "hidden", expected);
  h.replies.push(receipt(expected));
  h.start();
  await until(() => h.states.at(-1) === "verified");
  t.mock.timers.tick(30_000);
  assert.equal(h.calls, 1);
  assert.equal(h.states.at(-1), "verified");
  t.mock.timers.tick(30_001);
  assert.equal(h.calls, 1);
  assert.equal(h.states.at(-1), "checking");
  h.replies.push(receipt());
  h.window.dispatchEvent(new Event("focus"));
  await until(() => h.states.at(-1) === "verified");
  assert.equal(h.calls, 2);
});

test("a focused workspace classified hidden receives periodic owner evidence; actual background does not", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });
  const h = harness(t, "hidden", principal(expires(60_000)));
  h.setFocused(true);
  h.replies.push(receipt(), receipt(), receipt());
  h.start();
  await until(() => h.states.at(-1) === "verified");
  t.mock.timers.tick(30_000);
  await until(() => h.calls === 2 && h.states.at(-1) === "verified");
  h.setFocused(false);
  t.mock.timers.tick(30_000);
  assert.equal(h.calls, 2);
  h.setFocused(true);
  t.mock.timers.tick(30_000);
  await until(() => h.calls === 3 && h.states.at(-1) === "verified");
});

test("an owner outage while hidden withdraws presentation and an explicit retry restores only a fresh receipt", async t => {
  const h = harness(t);
  h.replies.push(unavailable(), receipt());
  h.start();
  await until(() => h.states.at(-1) === "unavailable");
  h.window.dispatchEvent(new Event("focus"));
  await until(() => h.states.at(-1) === "verified");
  assert.equal(h.calls, 2);
});

test("one tab return has one authoritative verification even when focus precedes visibility", async t => {
  const h = harness(t);
  const pending = Promise.withResolvers();
  h.replies.push(receipt(), pending.promise, denied());
  h.start();
  await until(() => h.states.at(-1) === "verified");
  h.setFocused(true);
  h.window.dispatchEvent(new Event("focus"));
  await until(() => h.calls === 2);
  h.visibility("visible");
  pending.resolve(receipt());
  await withSettledLock();
  assert.equal(h.calls, 2);
  assert.deepEqual(h.states, ["verified", "checking", "verified"]);
  assert.equal(h.invalidations, 0);
});

test("initial pageshow is not a second restoration of a newly loaded document", async t => {
  const h = harness(t, "visible");
  h.replies.push(receipt(), denied());
  h.start();
  await until(() => h.states.at(-1) === "verified");
  h.window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: false }));
  await withSettledLock();
  assert.equal(h.calls, 1);
  assert.deepEqual(h.states, ["verified"]);
  assert.equal(h.invalidations, 0);
});

test("a distinct departure during a pending return still requires a new owner receipt", async t => {
  const h = harness(t);
  const pending = Promise.withResolvers();
  h.replies.push(receipt(), pending.promise, denied());
  h.start();
  await until(() => h.states.at(-1) === "verified");
  h.setFocused(true);
  h.window.dispatchEvent(new Event("focus"));
  await until(() => h.calls === 2);
  h.visibility("visible");
  h.setFocused(false);
  h.window.dispatchEvent(new Event("blur"));
  h.visibility("hidden");
  h.setFocused(true);
  h.window.dispatchEvent(new Event("focus"));
  h.visibility("visible");
  pending.resolve(receipt());
  await until(() => h.invalidations === 1);
  assert.equal(h.calls, 3);
  assert.equal(h.states.at(-1), "invalidated");
  assert.equal(h.states.filter(s => s === "verified").length, 1);
});

test("a changed owner session while verification is pending invalidates the old receipt", async t => {
  const h = harness(t);
  const first = Promise.withResolvers();
  h.replies.push(first.promise, denied());
  h.start();
  await until(() => h.calls === 1);
  notifyOperatorSessionChanged();
  await until(() => h.states.at(-1) === "checking");
  first.resolve(receipt());
  await until(() => h.invalidations === 1);
  assert.deepEqual(h.states, ["checking", "invalidated"]);
  assert.equal(h.calls, 2);
});

test("page suspension prevents pending results from publishing and resume requires fresh owner verification", async t => {
  const h = harness(t, "visible");
  const first = Promise.withResolvers();
  h.replies.push(first.promise, receipt({ ...principal(), actorId: "operator-b" }));
  h.start();
  await until(() => h.calls === 1);
  h.window.dispatchEvent(new Event("pagehide"));
  assert.equal(h.states.at(-1), "checking");
  first.resolve(receipt());
  await withSettledLock();
  assert.deepEqual(h.states, ["checking"]);
  assert.equal(h.calls, 1);
  // A restored page can receive the previous read late; it may never admit it.
  h.window.dispatchEvent(new Event("pageshow"));
  await until(() => h.invalidations === 1);
  assert.ok(!h.states.includes("verified"));
  assert.equal(h.calls, 2);
});

test("a changed grant set invalidates rather than showing a prior workspace", async t => {
  const h = harness(t);
  h.replies.push(receipt({ ...principal(), grants: ["catalog"] }));
  h.start();
  await until(() => h.invalidations === 1);
  assert.deepEqual(h.states, ["invalidated"]);
  h.window.dispatchEvent(new Event("focus"));
  assert.equal(h.calls, 1);
});

test("a changed original-operator state invalidates even when grants match", async t => {
  const h = harness(t);
  h.replies.push(receipt({ ...principal(), originalOperator: true }));
  h.start();
  await until(() => h.invalidations === 1);
  assert.deepEqual(h.states, ["invalidated"]);
});

test("freeze and resume revalidate without accepting a hidden stale projection", async t => {
  const h = harness(t);
  h.replies.push(receipt(), receipt());
  h.start();
  await until(() => h.states.at(-1) === "verified");
  h.document.dispatchEvent(new Event("freeze"));
  assert.equal(h.states.at(-1), "checking");
  h.document.dispatchEvent(new Event("resume"));
  await until(() => h.calls === 2 && h.states.at(-1) === "verified");
});

test("logout or disposal rejects any in-flight presentation and retires browser listeners", async t => {
  const h = harness(t);
  const first = Promise.withResolvers();
  h.replies.push(first.promise);
  h.start();
  await until(() => h.calls === 1);
  h.signOut();
  h.stop();
  first.resolve(receipt());
  await withSettledLock();
  h.window.dispatchEvent(new Event("focus"));
  h.document.dispatchEvent(new Event("visibilitychange"));
  assert.deepEqual(h.states, []);
  assert.equal(h.calls, 1);
});

async function withSettledLock() {
  await navigator.locks.request("bthwani-operator-session", () => {});
  await new Promise(resolve => setImmediate(resolve));
}
