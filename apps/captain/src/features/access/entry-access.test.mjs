import assert from "node:assert/strict";
import { test } from "node:test";
import { bindRouteFocus } from "@bthwani/device-readiness/route-foreground";
import { CaptainStandingError } from "@bthwani/dsh";
import { IdentityClientError } from "@bthwani/identity";
import { captainEntryErrorMessage, createCaptainEntryAccess } from "./entry-access.ts";

const now = Date.parse("2026-12-01T00:00:00Z");
const guest = Object.freeze({ enabled: true, standingReady: true, recoveryRequired: false, session: null });
const recovery = Object.freeze({ ...guest, recoveryRequired: true });
const approved = (actorId = "captain-a", lifetime = 60_000) => ({
  ...guest,
  session: { actorId, role: "captain", sessionExpiresAt: new Date(now + lifetime).toISOString() },
  standing: { actorId, status: "APPROVED", version: 1 },
});
const settle = () => new Promise(resolve => setImmediate(resolve));

function harness(t, initial = "active", platform = "android") {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now });
  const reads = [], codes = [], verifies = [], leaves = [], listeners = new Map();
  const defer = (signal, args, requests) => new Promise((resolve, reject) => {
    requests.push({ signal, args, resolve, reject });
  });
  const owner = createCaptainEntryAccess({
    read: signal => defer(signal, [], reads),
    requestCode: (phone, signal) => defer(signal, [phone], codes),
    verify: (ticket, code, signal) => defer(signal, [ticket, code], verifies),
    leave: (signal, actor) => defer(signal, [actor], leaves),
  });
  const native = {
    currentState: initial,
    addEventListener(name, callback) {
      listeners.set(name, callback);
      return { remove() { listeners.delete(name); } };
    },
  };
  const focus = () => bindRouteFocus(platform, native, owner);
  const stop = focus();
  t.after(stop);
  return {
    owner, reads, codes, verifies, leaves, stop, focus, listeners,
    state: owner.getSnapshot,
    emit(name, value) {
      if (name === "change") native.currentState = value;
      listeners.get(name)(value);
    },
    async answer(value) { reads.at(-1).resolve(value); await settle(); },
    async enterCode(ticket = "ticket") {
      owner.setPhone(owner.getSnapshot(), "771234567");
      owner.requestCode(owner.getSnapshot());
      assert.deepEqual(codes.at(-1).args, ["+967771234567"]);
      codes.at(-1).resolve(ticket);
      await settle();
      owner.setCode(owner.getSnapshot(), "123456");
    },
  };
}

test("entry route waits for native interaction, aborts on Android blur and rejects old snapshots", async t => {
  const h = harness(t, null);
  assert.equal(h.reads.length, 0);
  h.emit("change", "active");
  h.emit("blur");
  assert.equal(h.reads[0].signal.aborted, true);
  h.reads[0].resolve(approved());
  await settle();
  assert.equal(h.state().admission, null);
  h.emit("change", "active");
  assert.equal(h.reads.length, 1);
  h.emit("focus");
  await h.answer(approved("captain-b"));
  const b = h.state();
  assert.equal(b.admission.session.actorId, "captain-b");
  h.stop();
  h.owner.signOut(b);
  assert.equal(h.state().admission, null);
  assert.equal(h.leaves.length, 0);
  assert.equal(h.listeners.size, 0);
});

test("verified logout captures actor; a stale action cannot revoke replacement context", async t => {
  const h = harness(t);
  await h.answer(approved());
  const a = h.state();
  h.owner.refresh(a);
  await h.answer(approved("captain-b"));
  const b = h.state();
  h.owner.signOut(a);
  assert.equal(h.leaves.length, 0);
  h.owner.signOut(b);
  h.owner.signOut(b);
  assert.deepEqual(h.leaves[0].args, ["captain-b"]);
  assert.equal(h.leaves.length, 1);
  assert.equal(h.state().admission, null);
  h.leaves[0].reject(new IdentityClientError(409, "CAPTAIN_CONTEXT_CHANGED"));
  await settle();
  assert.equal(h.state().error.cause.code, "CAPTAIN_CONTEXT_CHANGED");
  assert.equal(h.state().admission, null);
  h.owner.refresh(h.state());
  await h.answer(approved("captain-c"));
  h.owner.signOut(b);
  assert.equal(h.leaves.length, 1);
  assert.equal(h.state().admission.session.actorId, "captain-c");
});

test("only explicit current recovery can retire an unidentified installed session", async t => {
  const h = harness(t);
  await h.answer(guest);
  h.owner.signOut(h.state());
  assert.equal(h.leaves.length, 0);
  h.owner.refresh(h.state());
  await h.answer(recovery);
  const installed = h.state();
  h.owner.setPhone(h.state(), "771234567");
  h.owner.requestCode(installed);
  assert.equal(h.codes.length, 0);
  h.owner.signOut(installed);
  assert.deepEqual(h.leaves[0].args, [undefined]);
  h.leaves[0].resolve();
  await settle();
  assert.equal(h.reads.length, 3);
  await h.answer(guest);
  h.owner.signOut(installed);
  assert.equal(h.leaves.length, 1);
});

test("a phone proof belongs only to its focused visit and an approved receipt requires fresh standing", async t => {
  const h = harness(t);
  await h.answer(guest);
  h.owner.setPhone(h.state(), "bad");
  h.owner.requestCode(h.state());
  assert.equal(h.codes.length, 0);
  await h.enterCode();
  const first = h.state();
  h.owner.verify(first);
  assert.deepEqual(h.verifies[0].args, ["ticket", "123456"]);
  h.emit("blur");
  assert.equal(h.verifies[0].signal.aborted, true);
  h.emit("focus");
  await h.answer(guest);
  h.verifies[0].resolve({ state: "approved", session: approved().session });
  await settle();
  assert.equal(h.state().admission.session, null);
  assert.equal(h.state().ticket, "");
  assert.equal(h.reads.length, 2);
  h.owner.verify(first);
  assert.equal(h.verifies.length, 1);
  await h.enterCode("fresh");
  h.owner.verify(h.state());
  h.verifies[1].resolve({ state: "approved", session: approved("captain-b").session });
  await settle();
  assert.equal(h.state().admission, null);
  assert.equal(h.state().ticket, "");
  assert.equal(h.reads.length, 3);
  await h.answer(approved("captain-b"));
  assert.equal(h.state().admission.session.actorId, "captain-b");
  assert.equal(h.state().phone, "");
});

test("local validation identifies phone and code errors without dispatch and clears on correction", async t => {
  const h = harness(t);
  await h.answer(guest);
  h.owner.setPhone(h.state(), "bad");
  h.owner.requestCode(h.state());
  assert.equal(h.codes.length, 0);
  assert.deepEqual(h.state().error, { kind: "input", field: "phone" });
  assert.equal(captainEntryErrorMessage(h.state().error), "أدخل رقم هاتف يمنيًا صالحًا.");
  h.owner.setPhone(h.state(), "771234567");
  assert.equal(h.state().error, null);
  await h.enterCode();
  h.owner.setCode(h.state(), "bad");
  h.owner.verify(h.state());
  assert.equal(h.verifies.length, 0);
  assert.deepEqual(h.state().error, { kind: "input", field: "code" });
  assert.equal(captainEntryErrorMessage(h.state().error), "أدخل رمز التحقق المكوّن من ستة أرقام.");
  h.owner.setCode(h.state(), "123456");
  assert.equal(h.state().error, null);
  h.owner.verify(h.state());
  h.verifies[0].reject(new IdentityClientError(401, "UNAUTHORIZED"));
  await settle();
  assert.equal(h.state().error.kind, "operation");
  assert.equal(h.state().error.operation, "verify");
  assert.equal(h.state().error.cause.code, "UNAUTHORIZED");
  assert.match(captainEntryErrorMessage(h.state().error), /الرمز غير صالح/);
  assert.equal(h.state().ticket, "ticket");
});

test("pending application retains phone for a new proof; editing and definite code rejection stay bounded", async t => {
  const h = harness(t);
  await h.answer(guest);
  await h.enterCode();
  h.owner.setCode(h.state(), "abc");
  h.owner.verify(h.state());
  assert.equal(h.verifies.length, 0);
  h.owner.setCode(h.state(), "123456");
  h.owner.verify(h.state());
  h.verifies[0].reject(new IdentityClientError(400, "INVALID_CODE"));
  await settle();
  assert.equal(h.state().ticket, "ticket");
  h.owner.editPhone(h.state());
  assert.equal(h.state().code, "");
  assert.equal(h.state().ticket, "");
  await h.enterCode("second");
  h.owner.verify(h.state());
  h.verifies[1].resolve({ state: "pending" });
  await settle();
  assert.equal(h.state().pending, true);
  assert.equal(h.state().phone, "771234567");
  assert.equal(h.state().ticket, "");
  await h.enterCode("third");
  assert.equal(h.state().pending, false);
  h.owner.verify(h.state());
  h.verifies[2].reject(new CaptainStandingError(503, "OPERATION_RESULT_UNKNOWN"));
  await settle();
  assert.equal(h.state().admission, null);
  assert.equal(h.state().ticket, "");
  assert.equal(h.state().error.cause.code, "OPERATION_RESULT_UNKNOWN");
});

test("deadline and lost logout do not replay commands, late replies cannot revive entry", async t => {
  const h = harness(t);
  t.mock.timers.tick(20_000);
  assert.equal(h.reads[0].signal.aborted, true);
  assert.equal(h.state().error.cause.code, "OWNER_UNAVAILABLE");
  h.reads[0].resolve(approved());
  await settle();
  assert.equal(h.state().admission, null);
  h.owner.refresh(h.state());
  await h.answer(approved("captain-b", 90_000));
  h.owner.signOut(h.state());
  t.mock.timers.tick(20_000);
  assert.equal(h.leaves[0].signal.aborted, true);
  assert.equal(h.state().error.cause.code, "OPERATION_RESULT_UNKNOWN");
  t.mock.timers.tick(30_000);
  assert.equal(h.leaves.length, 1);
  h.leaves[0].resolve();
  await settle();
  assert.equal(h.state().admission, null);
  assert.equal(h.reads.length, 2);
});

test("read expiration and polling withdraw old actor; invalid standing or role cannot be published", async t => {
  const h = harness(t);
  await h.answer(approved("captain-a", 10_000));
  const a = h.state();
  t.mock.timers.tick(10_000);
  assert.equal(h.state().admission, null);
  assert.equal(h.reads.length, 2);
  h.owner.signOut(a);
  assert.equal(h.leaves.length, 0);
  await h.answer({ ...approved(), standing: { actorId: "foreign", status: "APPROVED", version: 1 } });
  assert.equal(h.state().admission, null);
  assert.equal(h.state().error.cause.code, "OWNER_RESPONSE_INVALID");
  h.owner.refresh(h.state());
  await h.answer({ ...approved(), session: { ...approved().session, role: "merchant" } });
  assert.equal(h.state().admission, null);
  h.owner.refresh(h.state());
  await h.answer(approved("captain-a", 100_000));
  t.mock.timers.tick(30_000);
  assert.equal(h.state().admission, null);
  assert.equal(h.reads.length, 5);
  h.reads[4].reject(new Error("network"));
  await settle();
  assert.equal(h.state().admission, null);
});

test("standing outage permits local form entry but no command", async t => {
  const h = harness(t);
  await h.answer({ ...guest, standingReady: false });
  h.owner.setPhone(h.state(), "771234567");
  assert.equal(h.state().phone, "771234567");
  h.owner.requestCode(h.state());
  assert.equal(h.codes.length, 0);
  h.stop();
});

test("subscribers observe stable snapshots and an elapsed rendered session cannot authorize logout", async t => {
  const h = harness(t);
  const notifications = [];
  const unsubscribe = h.owner.subscribe(() => notifications.push(h.state()));
  assert.equal(h.owner.getServerSnapshot().admission, null);
  await h.answer(approved("captain-a", 15_000));
  const rendered = h.state();
  assert.equal(h.state(), rendered);
  assert.equal(notifications.at(-1), rendered);
  assert.equal(Object.isFrozen(rendered), true);
  unsubscribe();
  t.mock.timers.setTime(now + 16_000);
  h.owner.signOut(rendered);
  assert.equal(h.leaves.length, 0);
  assert.equal(h.reads.length, 2);
  assert.equal(h.state().admission, null);
  assert.equal(notifications.length, 1);
  await h.answer(guest);
});

test("interrupted phone issue, verified logout success and definite owner failure never reuse detached actions", async t => {
  const h = harness(t);
  await h.answer(guest);
  h.owner.setPhone(h.state(), "771234567");
  const request = h.state();
  h.owner.requestCode(request);
  h.emit("blur");
  h.emit("focus");
  await h.answer(guest);
  h.codes[0].resolve("late");
  await settle();
  assert.equal(h.state().ticket, "");
  h.owner.requestCode(request);
  assert.equal(h.codes.length, 1);
  h.owner.setPhone(h.state(), "771234567");
  h.owner.requestCode(h.state());
  h.codes[1].reject(new IdentityClientError(429, "PHONE_CHALLENGE_LIMIT"));
  await settle();
  assert.equal(h.state().error.cause.code, "PHONE_CHALLENGE_LIMIT");
  assert.equal(h.state().phone, "771234567");
  h.owner.refresh(h.state());
  await h.answer(approved("captain-b"));
  h.owner.signOut(h.state());
  assert.deepEqual(h.leaves[0].args, ["captain-b"]);
  h.leaves[0].resolve();
  await settle();
  assert.equal(h.state().admission, null);
  await h.answer(guest);
  assert.equal(h.state().phone, "");
});

test("verification readback refuses a substituted actor; stale input events cannot cross a focused visit", async t => {
  const h = harness(t);
  await h.answer(guest);
  const oldPhone = h.state();
  await h.enterCode("first");
  const oldCode = h.state();
  h.emit("blur");
  h.emit("focus");
  await h.answer(guest);
  h.owner.setPhone(oldPhone, "733333333");
  assert.equal(h.state().phone, "");
  await h.enterCode("second");
  h.owner.setCode(oldCode, "999999");
  assert.equal(h.state().code, "123456");
  h.owner.verify(h.state());
  h.verifies[0].resolve({ state: "approved", session: approved().session });
  await settle();
  await h.answer(approved("captain-b"));
  assert.equal(h.state().admission, null);
  assert.equal(h.state().error.cause.code, "CAPTAIN_CONTEXT_CHANGED");
  h.owner.refresh(h.state());
  await h.answer(approved("captain-b"));
  assert.equal(h.state().admission.session.actorId, "captain-b");
});

test("an invalid issued session consumes the proof but cannot trigger unbound reconciliation", async t => {
  const h = harness(t);
  await h.answer(guest);
  await h.enterCode();
  h.owner.verify(h.state());
  h.verifies[0].resolve({ state: "approved", session: { ...approved().session, role: "merchant" } });
  await settle();
  assert.equal(h.state().admission, null);
  assert.equal(h.state().ticket, "");
  assert.equal(h.state().error.cause.code, "PHONE_CHALLENGE_CONSUMED");
  assert.equal(h.reads.length, 1);
});

test("entry refuses an elapsed owner read and phone receipt before timer delivery", async t => {
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  const h = harness(t);
  clock = 20000;
  await h.answer(approved());
  assert.equal(h.state().admission, null);
  assert.equal(h.state().error.cause.code, "OWNER_UNAVAILABLE");
  h.owner.refresh(h.state());
  await h.answer(guest);
  h.owner.setPhone(h.state(), "771234567");
  h.owner.requestCode(h.state());
  clock = 40000;
  h.codes[0].resolve("late");
  await settle();
  assert.equal(h.state().ticket, "");
  assert.equal(h.state().error.cause.code, "OPERATION_RESULT_UNKNOWN");
});

test("entry publication losing focus cannot dispatch an obsolete logout", async t => {
  const h = harness(t);
  await h.answer(approved());
  const unsubscribe = h.owner.subscribe(() => {
    if (h.state().busy) {
      unsubscribe();
      h.emit("blur");
    }
  });
  t.after(unsubscribe);
  h.owner.signOut(h.state());
  assert.equal(h.leaves.length, 0);
  assert.equal(h.state().admission, null);
});

test("late verification cannot reconcile into an expired visit", async t => {
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  const h = harness(t);
  await h.answer(guest);
  await h.enterCode();
  h.owner.verify(h.state());
  clock = 20000;
  h.verifies[0].resolve({ state: "approved", session: approved().session });
  await settle();
  assert.equal(h.reads.length, 1);
  assert.equal(h.state().ticket, "");
  assert.equal(h.state().error.cause.code, "OPERATION_RESULT_UNKNOWN");
});

test("verification reconciliation reserves the matching actor before publishing a refreshable state", async t => {
  const h = harness(t);
  await h.answer(guest);
  await h.enterCode();
  const unsubscribe = h.owner.subscribe(() => {
    const state = h.state();
    if (!state.busy && !state.admission && !state.error) h.owner.refresh(state);
  });
  t.after(unsubscribe);
  h.owner.verify(h.state());
  h.verifies[0].resolve({ state: "approved", session: approved("captain-a").session });
  await settle();
  assert.equal(h.reads.length, 2);
  await h.answer(approved("captain-b"));
  assert.equal(h.state().admission, null);
  assert.equal(h.state().error.cause.code, "CAPTAIN_CONTEXT_CHANGED");
});

test("browser entry uses the canonical foreground scope and owner denial, not a platform exclusion", async t => {
  const window = new EventTarget(), document = new EventTarget();
  document.visibilityState = "visible";
  document.hasFocus = () => true;
  globalThis.window = window;
  globalThis.document = document;
  t.after(() => { delete globalThis.window; delete globalThis.document; });
  const reads = [], commands = [];
  const owner = createCaptainEntryAccess({
    read: signal => new Promise(resolve => reads.push({signal, resolve})),
    requestCode: async () => { commands.push("request"); },
    verify: async () => { commands.push("verify"); },
    leave: async () => { commands.push("leave"); },
  });
  const dispose = bindRouteFocus("web", {currentState: null, addEventListener() { assert.fail("native listener"); }}, owner);
  t.after(dispose);
  assert.equal(reads.length, 1);
  window.dispatchEvent(new Event("blur"));
  assert.equal(reads[0].signal.aborted, true);
  reads[0].resolve(guest);
  await settle();
  assert.equal(owner.getSnapshot().admission, null);
  window.dispatchEvent(new Event("focus"));
  assert.equal(reads.length, 2);
  reads[1].resolve({ ...guest, enabled: false, standingReady: false });
  await settle();
  const denied = owner.getSnapshot();
  assert.equal(denied.admission.enabled, false);
  owner.setPhone(denied, "771234567");
  owner.requestCode(denied);
  owner.verify(denied);
  owner.signOut(denied);
  assert.deepEqual(commands, []);
  assert.equal(owner.getSnapshot().phone, "");
  dispose();
});

test("browser phone verification reconciles only its issued family, even for the same actor", async t => {
  const h = harness(t);
  const familyId = "12345678-1234-4234-8234-123456789abc";
  await h.answer(guest);
  await h.enterCode();
  h.owner.verify(h.state());
  h.verifies[0].resolve({ state: "approved", session: approved().session, familyId });
  await settle();
  await h.answer({ ...approved(), familyId: "12345678-1234-4234-8234-123456789abd" });
  assert.equal(h.state().admission, null);
  assert.equal(h.state().error.cause.code, "CAPTAIN_CONTEXT_CHANGED");
});

test("DSH-denied browser session permits only explicit logout of its exact family", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now });
  const familyId = "12345678-1234-4234-8234-123456789abc";
  const leaves = [];
  const owner = createCaptainEntryAccess({
    read: async () => ({ ...recovery, session: approved().session, familyId }),
    requestCode: async () => assert.fail("unexpected phone challenge"),
    verify: async () => assert.fail("unexpected verification"),
    leave: (signal, actorId, family) => new Promise(resolve => leaves.push({ signal, actorId, family, resolve })),
  });
  const scope = owner.focus(true);
  t.after(scope.dispose);
  await settle();
  const state = owner.getSnapshot();
  assert.equal(state.admission.recoveryRequired, true);
  assert.equal(state.admission.familyId, familyId);
  owner.requestCode(state);
  owner.verify(state);
  owner.signOut(state);
  assert.equal(leaves.length, 1);
  assert.equal(leaves[0].actorId, "captain-a");
  assert.equal(leaves[0].family, familyId);
});

test("entry cannot regain an expired grant after a wall clock rollback", async t => {
  let mono = 100;
  t.mock.method(performance, "now", () => mono);
  const h = harness(t);
  await h.answer(approved("captain-a", 500));
  const original = h.state();
  assert.equal(original.admission.session.actorId, "captain-a");
  mono += 1000;
  t.mock.timers.setTime(now + 1000);
  assert.equal(h.state().admission, null);
  t.mock.timers.setTime(now - 10000);
  assert.equal(h.state().admission, null);
  h.owner.signOut(original);
  assert.equal(h.leaves.length, 0);
});

test("native DSH-denied session can only retire the verified actor, never request a new login", async t => {
  const h = harness(t);
  await h.answer({ ...recovery, session: approved().session });
  const state = h.state();
  assert.equal(state.admission.recoveryRequired, true);
  assert.equal(state.admission.session.actorId, "captain-a");
  h.owner.setPhone(state, "771234567");
  h.owner.requestCode(state);
  h.owner.verify(state);
  assert.equal(h.codes.length, 0);
  assert.equal(h.verifies.length, 0);
  h.owner.signOut(state);
  assert.equal(h.leaves.length, 1);
  assert.deepEqual(h.leaves[0].args, ["captain-a"]);
  h.leaves[0].resolve();
  await settle();
  await h.answer(guest);
  assert.equal(h.state().admission.recoveryRequired, false);
});

test("entry refuses malformed admission flags, family and contradictory guest evidence", async t => {
  const h = harness(t);
  for (const value of [
    { ...approved(), enabled: "true" },
    { ...approved(), recoveryRequired: 0 },
    { ...approved(), familyId: "not-a-family" },
    { ...guest, familyId: "12345678-1234-4234-8234-123456789abc" },
    { ...guest, standing: approved().standing },
    { ...guest, session: undefined },
    { ...recovery, enabled: false },
  ]) {
    await h.answer(value);
    assert.equal(h.state().admission, null);
    assert.equal(h.state().error.cause.code, "OWNER_RESPONSE_INVALID");
    h.owner.refresh(h.state());
  }
  await h.answer(approved());
  assert.equal(h.state().admission.session.actorId, "captain-a");
});

test("entry rejects accessor and inherited admission flags without executing them", async t => {
  const h = harness(t);
  let accessed = 0;
  for (const result of [
    { ...approved(), get enabled() { accessed++; return true; } },
    Object.assign(Object.create({ enabled: true }), { standingReady: true, recoveryRequired: false, session: approved().session, standing: approved().standing }),
    { ...approved(), obsolete: true },
  ]) {
    await h.answer(result);
    assert.equal(h.state().admission, null);
    assert.equal(h.state().error.cause.code, "OWNER_RESPONSE_INVALID");
    h.owner.refresh(h.state());
  }
  assert.equal(accessed, 0);
});

test("entry consumes an invalid verification outcome without starting a replacement session read", async t => {
  const h = harness(t);
  let accessed = 0;
  for (const result of [
    { state: "unexpected", session: approved().session },
    { state: "approved", session: approved().session, familyId: "invalid" },
    { state: "pending", session: approved().session },
    { get state() { accessed++; return "approved"; }, session: approved().session },
  ]) {
    await h.answer(guest);
    await h.enterCode();
    const before = h.reads.length;
    h.owner.verify(h.state());
    h.verifies.at(-1).resolve(result);
    await settle();
    assert.equal(h.state().admission, null);
    assert.equal(h.state().ticket, "");
    assert.equal(h.state().error.cause.code, "PHONE_CHALLENGE_CONSUMED");
    assert.equal(h.reads.length, before);
    h.owner.refresh(h.state());
  }
  assert.equal(accessed, 0);
});
