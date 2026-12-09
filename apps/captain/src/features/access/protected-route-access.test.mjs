import assert from "node:assert/strict";
import { test } from "node:test";
import { bindRouteFocus } from "@bthwani/device-readiness/route-foreground";
import { IdentityClientError } from "@bthwani/identity";
import { acknowledgeCaptainNotification, readCaptainNotifications } from "../notifications/inbox-transport.web.ts";
import { createCaptainWalletReaders } from "../wallet/wallet-transport.web.ts";
import { createCaptainProtectedAccess } from "./protected-route-access.ts";

const now = Date.parse("2026-12-01T00:00:00Z");
const admitted = (actorId = "captain-a", version = 1, lifetime = 60_000) => ({
  enabled: true, standingReady: true,
  session: { actorId, role: "captain", sessionExpiresAt: new Date(now + lifetime).toISOString() },
  standing: { actorId, status: "APPROVED", version },
});
const settle = () => new Promise(resolve => setImmediate(resolve));
function harness(t, initial = "active", platform = "android") {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now });
  const reads = [], leaves = [], listeners = new Map();
  const pending = (signal, actorId, requests) => new Promise((resolve, reject) => {
    requests.push({ signal, actorId, resolve, reject });
  });
  const owner = createCaptainProtectedAccess({
    read: signal => pending(signal, undefined, reads),
    leave: (signal, actorId) => pending(signal, actorId, leaves),
  });
  const native = {
    currentState: initial,
    addEventListener(name, handler) {
      listeners.set(name, handler);
      return { remove() { listeners.delete(name); } };
    },
  };
  const focus = () => bindRouteFocus(platform, native, owner);
  const stop = focus();
  t.after(stop);
  return { owner, reads, leaves, listeners, native, stop, focus,
    emit(name, value) {
      if (name === "change") native.currentState = value;
      listeners.get(name)(value);
    },
  };
}

test("initial inactivity, Android interaction blur and route disposal retire all stale reads", async t => {
  const h = harness(t, null);
  assert.equal(h.reads.length, 0);
  h.emit("change", "active");
  assert.equal(h.reads.length, 1);
  h.emit("blur");
  assert.equal(h.reads[0].signal.aborted, true);
  h.reads[0].resolve(admitted());
  await settle();
  assert.equal(h.owner.getSnapshot().kind, "checking");
  h.emit("change", "active");
  t.mock.timers.tick(30_000);
  assert.equal(h.reads.length, 1);
  h.emit("focus");
  h.reads[1].resolve(admitted("captain-b", 2, 90_000));
  await settle();
  const current = h.owner.getSnapshot();
  assert.equal(current.session.actorId, "captain-b");
  h.stop();
  assert.equal(h.owner.getSnapshot().kind, "checking");
  assert.equal(h.listeners.size, 0);
  h.owner.signOut(current);
  assert.equal(h.leaves.length, 0);
});

test("polling keeps a current grant only until expiry; a stalled read releases on its deadline", async t => {
  const h = harness(t);
  h.reads[0].resolve(admitted("captain-a", 1, 40_000));
  await settle();
  const initial = h.owner.getSnapshot();
  assert.equal(initial.kind, "allowed");
  t.mock.timers.tick(30_000);
  assert.equal(h.reads.length, 2);
  assert.equal(h.owner.getSnapshot(), initial);
  t.mock.timers.tick(10_000);
  assert.equal(h.owner.getSnapshot().kind, "checking");
  t.mock.timers.tick(10_000);
  assert.equal(h.reads[1].signal.aborted, true);
  const unavailable = h.owner.getSnapshot();
  assert.equal(unavailable.kind, "unavailable");
  h.reads[1].resolve(admitted("captain-b", 2, 100_000));
  await settle();
  assert.equal(h.owner.getSnapshot(), unavailable);
  h.owner.retry(unavailable);
  h.reads[2].resolve(admitted("captain-b", 2, 100_000));
  await settle();
  assert.equal(h.owner.getSnapshot().kind, "denied");
  h.owner.signOut(initial);
  assert.equal(h.leaves.length, 0);
  h.emit("blur");
  h.emit("focus");
  h.reads[3].resolve(admitted("captain-b", 2, 100_000));
  await settle();
  assert.equal(h.owner.getSnapshot().session.actorId, "captain-b");
});

test("denied or inconsistent owner results cannot mount a workspace", async t => {
  const cases = [
    { ...admitted(), enabled: false },
    { ...admitted(), enabled: "true" },
    { ...admitted(), recoveryRequired: 0 },
    { ...admitted(), familyId: "not-a-family" },
    { ...admitted(), standingReady: false },
    { ...admitted(), recoveryRequired: true },
    { ...admitted(), session: null },
    { ...admitted(), session: { ...admitted().session, role: "merchant" } },
    { ...admitted(), standing: undefined },
    { ...admitted(), standing: { ...admitted().standing, actorId: "another" } },
    { ...admitted(), standing: { ...admitted().standing, status: "SUSPENDED" } },
    { ...admitted(), standing: { ...admitted().standing, version: 0 } },
    { ...admitted(), standing: { ...admitted().standing, version: 1.5 } },
    { ...admitted(), standing: { ...admitted().standing, version: Number.MAX_SAFE_INTEGER - 1 } },
    { ...admitted(), standing: { ...admitted().standing, version: Number.MAX_SAFE_INTEGER } },
    admitted("captain-a", 1, 0),
  ];
  const h = harness(t);
  for (const value of cases) {
    h.reads.at(-1).resolve(value);
    await settle();
    assert.equal(h.owner.getSnapshot().kind, "denied");
    h.emit("blur"); h.emit("focus");
  }
  h.reads.at(-1).reject(new Error("unavailable"));
  await settle();
  assert.equal(h.owner.getSnapshot().kind, "unavailable");
});

test("unknown logout never auto-replays on polling or focus; explicit retry is actor-bound", async t => {
  const h = harness(t);
  h.reads[0].resolve(admitted());
  await settle();
  const old = h.owner.getSnapshot();
  h.owner.signOut(old);
  h.owner.signOut(old);
  assert.equal(h.leaves.length, 1);
  assert.equal(h.leaves[0].actorId, "captain-a");
  assert.equal(h.owner.getSnapshot().kind, "signing-out");
  t.mock.timers.tick(8_000);
  assert.equal(h.leaves[0].signal.aborted, true);
  assert.equal(h.owner.getSnapshot().kind, "sign-out-unconfirmed");
  h.emit("blur"); h.emit("focus");
  t.mock.timers.tick(30_000);
  assert.equal(h.leaves.length, 1);
  assert.equal(h.reads.length, 1);
  const retry = h.owner.getSnapshot();
  h.leaves[0].resolve();
  await settle();
  assert.equal(h.owner.getSnapshot(), retry);
  h.owner.retry(retry);
  assert.equal(h.leaves[1].actorId, "captain-a");
  h.leaves[1].reject(new IdentityClientError(409, "CAPTAIN_CONTEXT_CHANGED"));
  await settle();
  assert.equal(h.owner.getSnapshot().kind, "denied");
});

test("logout interruption hides workspace and only current explicit retry can confirm departure", async t => {
  const h = harness(t);
  h.reads[0].resolve(admitted());
  await settle();
  h.owner.signOut(h.owner.getSnapshot());
  h.emit("blur");
  assert.equal(h.leaves[0].signal.aborted, true);
  const inactive = h.owner.getSnapshot();
  h.owner.retry(inactive);
  assert.equal(h.leaves.length, 1);
  h.emit("focus");
  h.owner.retry(h.owner.getSnapshot());
  h.leaves[1].reject(new Error("unknown"));
  await settle();
  assert.equal(h.owner.getSnapshot().kind, "sign-out-unconfirmed");
  h.owner.retry(h.owner.getSnapshot());
  h.leaves[2].resolve();
  await settle();
  assert.equal(h.owner.getSnapshot().kind, "denied");
});

test("protected read cannot admit a late receipt before timer delivery", async t => {
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  const h = harness(t);
  clock = 20000;
  h.reads[0].resolve(admitted());
  await settle();
  assert.equal(h.owner.getSnapshot().kind, "unavailable");
  assert.equal(h.reads[0].signal.aborted, true);
});

test("protected logout cannot dispatch after signing-out publication loses focus", async t => {
  const h = harness(t);
  h.reads[0].resolve(admitted());
  await settle();
  const unsubscribe = h.owner.subscribe(() => {
    if (h.owner.getSnapshot().kind === "signing-out") {
      unsubscribe();
      h.emit("blur");
    }
  });
  t.after(unsubscribe);
  h.owner.signOut(h.owner.getSnapshot());
  assert.equal(h.leaves.length, 0);
  h.emit("focus");
  assert.equal(h.owner.getSnapshot().kind, "sign-out-unconfirmed");
  h.owner.retry(h.owner.getSnapshot());
  assert.equal(h.leaves.length, 1);
  assert.equal(h.leaves[0].actorId, "captain-a");
});

test("protected snapshot withdraws elapsed authority before expiry timer delivery", async t => {
  const h = harness(t);
  h.reads[0].resolve(admitted("captain-a", 1, 10000));
  await settle();
  t.mock.timers.setTime(now + 10000);
  assert.equal(h.owner.getSnapshot().kind, "checking");
});

test("browser protected route admits only fresh owner standing and withdraws it on page departure", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now });
  const window = new EventTarget(), document = new EventTarget();
  document.visibilityState = "visible";
  document.hasFocus = () => true;
  globalThis.window = window;
  globalThis.document = document;
  t.after(() => { delete globalThis.window; delete globalThis.document; });
  const reads = [];
  const owner = createCaptainProtectedAccess({
    read: signal => new Promise(resolve => reads.push({signal, resolve})),
    leave: async () => assert.fail("unexpected logout"),
  });
  const dispose = bindRouteFocus("web", {currentState: null, addEventListener() { assert.fail("native listener"); }}, owner);
  t.after(dispose);
  assert.equal(reads.length, 1);
  window.dispatchEvent(new Event("pagehide"));
  assert.equal(reads[0].signal.aborted, true);
  reads[0].resolve(admitted());
  await settle();
  assert.equal(owner.getSnapshot().kind, "checking");
  window.dispatchEvent(new Event("pageshow"));
  assert.equal(reads.length, 2);
  reads[1].resolve({ ...admitted(), standing: undefined });
  await settle();
  assert.equal(owner.getSnapshot().kind, "denied");
  window.dispatchEvent(new Event("blur"));
  window.dispatchEvent(new Event("focus"));
  assert.equal(reads.length, 3);
  reads[2].resolve(admitted());
  await settle();
  assert.equal(owner.getSnapshot().kind, "allowed");
  document.visibilityState = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(owner.getSnapshot().kind, "checking");
  dispose();
});

test("protected Captain browser view cannot adopt a replacement family during a focused visit", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now });
  const familyId = "12345678-1234-4234-8234-123456789abc";
  const requests = [];
  const owner = createCaptainProtectedAccess({
    read: (signal, expected) => new Promise(resolve => requests.push({ signal, expected, resolve })),
    leave: async () => assert.fail("unexpected logout"),
  });
  const scope = owner.focus(true, () => true);
  t.after(scope.dispose);
  requests[0].resolve({ ...admitted(), familyId });
  await settle();
  assert.equal(owner.getSnapshot().kind, "allowed");
  assert.equal(owner.getSnapshot().familyId, familyId);
  t.mock.timers.tick(30_000);
  assert.deepEqual(requests[1].expected, { actorId: "captain-a", familyId });
  requests[1].resolve({ ...admitted(), familyId: "12345678-1234-4234-8234-123456789abd" });
  await settle();
  assert.equal(owner.getSnapshot().kind, "denied");
});

test("interrupted browser logout retries only the initiating family, including after focus loss", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now });
  const familyId = "12345678-1234-4234-8234-123456789abc";
  const leaves = [];
  const owner = createCaptainProtectedAccess({
    read: async () => ({ ...admitted(), familyId }),
    leave: (signal, actorId, family) => new Promise((resolve, reject) => leaves.push({ signal, actorId, family, resolve, reject })),
  });
  const scope = owner.focus(true, () => true);
  t.after(scope.dispose);
  await settle();
  owner.signOut(owner.getSnapshot());
  assert.equal(leaves[0].family, familyId);
  scope.setActive(false);
  assert.equal(leaves[0].signal.aborted, true);
  scope.setActive(true);
  assert.equal(owner.getSnapshot().kind, "sign-out-unconfirmed");
  owner.retry(owner.getSnapshot());
  assert.equal(leaves[1].actorId, "captain-a");
  assert.equal(leaves[1].family, familyId);
  leaves[1].reject(new IdentityClientError(409, "SESSION_CONTEXT_CHANGED"));
  await settle();
  assert.equal(owner.getSnapshot().kind, "denied");
});

test("native protected visit rejects replacement actor and platform family on ordinary polling", async t => {
  const h = harness(t);
  h.reads[0].resolve(admitted());
  await settle();
  const first = h.owner.getSnapshot();
  assert.equal(first.session.actorId, "captain-a");
  t.mock.timers.tick(30_000);
  h.reads[1].resolve(admitted("captain-a", 2, 120_000));
  await settle();
  assert.equal(h.owner.getSnapshot().standing.version, 2);
  t.mock.timers.tick(30_000);
  h.reads[2].resolve(admitted("captain-b", 1, 120_000));
  await settle();
  assert.equal(h.owner.getSnapshot().kind, "denied");
  h.owner.signOut(first);
  assert.equal(h.leaves.length, 0);
  h.emit("blur");
  h.emit("focus");
  h.reads[3].resolve(admitted("captain-b", 1, 120_000));
  await settle();
  assert.equal(h.owner.getSnapshot().session.actorId, "captain-b");
  t.mock.timers.tick(30_000);
  h.reads[4].resolve({ ...admitted("captain-b", 1, 180_000), familyId: "12345678-1234-4234-8234-123456789abc" });
  await settle();
  assert.equal(h.owner.getSnapshot().kind, "denied");
});

test("protected access cannot regain an expired grant after a wall clock rollback", async t => {
  let mono = 100;
  t.mock.method(performance, "now", () => mono);
  const h = harness(t);
  h.reads[0].resolve(admitted("captain-a", 1, 500));
  await settle();
  const original = h.owner.getSnapshot();
  assert.equal(original.kind, "allowed");
  mono += 1000;
  t.mock.timers.setTime(now + 1000);
  assert.equal(h.owner.getSnapshot().kind, "checking");
  t.mock.timers.setTime(now - 10000);
  assert.equal(h.owner.getSnapshot().kind, "checking");
  h.owner.signOut(original);
  assert.equal(h.leaves.length, 0);
});

test("admitted browser receipt cannot regain private dispatch after monotonic expiry and wall rollback", async t => {
  let mono = 100;
  t.mock.method(performance, "now", () => mono);
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now });
  const familyId = "12345678-1234-4234-8234-123456789abc";
  const owner = createCaptainProtectedAccess({
    read: async () => ({ ...admitted("captain-a", 1, 500), familyId }),
    leave: async () => assert.fail("unexpected logout"),
  });
  const scope = owner.focus(true, () => true);
  t.after(scope.dispose);
  await settle();
  const original = owner.getSnapshot();
  assert.equal(original.kind, "allowed");
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://captain.bthwani.localhost:8083" } });
  t.after(() => previous ? Object.defineProperty(globalThis, "location", previous) : Reflect.deleteProperty(globalThis, "location"));
  const fetch = t.mock.method(globalThis, "fetch", () => { assert.fail("expired evidence reached an owner"); });
  mono += 1000;
  t.mock.timers.setTime(now - 10000);
  assert.equal(owner.getSnapshot().kind, "checking");
  const readers = createCaptainWalletReaders(original.session, original.familyId);
  const signal = new AbortController().signal;
  const cursor = Buffer.from("2026-12-01T00:00:00Z|funding-0001").toString("base64url");
  await assert.rejects(readCaptainNotifications(signal, original.standing, original.session, original.familyId), { code: "CAPTAIN_CONTEXT_CHANGED" });
  await assert.rejects(acknowledgeCaptainNotification(signal, original.standing, original.session, original.familyId, "captain-standing-1"), { code: "CAPTAIN_CONTEXT_CHANGED" });
  await assert.rejects(readers.read(original.standing, signal), { code: "CAPTAIN_CONTEXT_CHANGED" });
  await assert.rejects(readers.page(original.standing, cursor, signal), { code: "CAPTAIN_CONTEXT_CHANGED" });
  assert.equal(fetch.mock.callCount(), 0);
});

test("ordinary matching receipt retains consumer identity without extending its lifetime", async t => {
  const h = harness(t);
  h.reads[0].resolve(admitted());
  await settle();
  const first = h.owner.getSnapshot();
  t.mock.timers.tick(30_000);
  h.reads[1].resolve(admitted());
  await settle();
  const next = h.owner.getSnapshot();
  assert.equal(next.kind, "allowed");
  assert.equal(next.session, first.session);
  assert.equal(next.expiresAt, first.expiresAt);
});

test("workspace admits detached immutable canonical standing, never mutable owner objects", async t => {
  const h = harness(t);
  const input = admitted();
  h.reads[0].resolve(input);
  await settle();
  const workspace = h.owner.getSnapshot();
  assert.equal(workspace.kind, "allowed");
  assert.ok(Object.isFrozen(workspace));
  assert.ok(Object.isFrozen(workspace.session));
  assert.ok(Object.isFrozen(workspace.standing));
  assert.notEqual(workspace.session, input.session);
  assert.notEqual(workspace.standing, input.standing);
  input.session.actorId = "foreign";
  input.standing.actorId = "foreign";
  input.standing.version = Number.MAX_SAFE_INTEGER;
  assert.deepEqual(workspace.standing, admitted().standing);
  assert.deepEqual(workspace.session, admitted().session);
  h.emit("blur");
  assert.equal(h.owner.getSnapshot().kind, "checking");
});
