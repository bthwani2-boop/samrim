import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { bindRouteForeground } from "@bthwani/device-readiness/route-foreground";
import { DshPublicError, MerchantStandingError } from "@bthwani/dsh";
import { IdentityClientError } from "@bthwani/identity";
import { createMerchantEntryAccess, merchantEntryErrorMessage } from "./entry-access.ts";

const start = Date.parse("2026-12-01T00:00:00Z");
const guest = { enabled: true, session: null };
const session = (actorId = "merchant-a", ms = 100_000) => ({
  actorId, role: "merchant", sessionExpiresAt: new Date(start + ms).toISOString(),
});
const admitted = (actorId = "merchant-a", ms = 100_000) => ({ enabled: true, session: session(actorId, ms) });
const standing = actorId => ({ actorId, stores: [] });
const settle = () => new Promise(resolve => setImmediate(resolve));

function harness(t, initial = "active", platform = "android") {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: start });
  const reads = [], standings = [], codes = [], verifies = [], leaves = [], listeners = new Map();
  const defer = (signal, args, list) => new Promise((resolve, reject) => list.push({ signal, args, resolve, reject }));
  const owner = createMerchantEntryAccess({
    read: signal => defer(signal, [], reads),
    standing: (signal, actor, original) => {
      const result = defer(signal, [actor], standings);
      standings.at(-1).expiresAt = Date.parse(original.sessionExpiresAt);
      return result;
    },
    requestCode: (phone, signal) => defer(signal, [phone], codes),
    verify: (ticket, code, signal) => defer(signal, [ticket, code], verifies),
    leave: (signal, actor) => defer(signal, [actor], leaves),
  });
  const native = { currentState: initial, addEventListener(name, callback) {
    listeners.set(name, callback);
    return { remove() { listeners.delete(name); } };
  } };
  const focus = () => bindRouteForeground(platform, native, owner.open);
  const stop = focus();
  t.after(stop);
  return {
    owner, reads, standings, codes, verifies, leaves, stop, focus, listeners, native,
    state: owner.getSnapshot,
    emit(name, value) {
      if (name === "change") native.currentState = value;
      listeners.get(name)(value);
    },
    async answer(value) { reads.at(-1).resolve(value); await settle(); },
    async stand(value, expiresAt = standings.at(-1).expiresAt) { standings.at(-1).resolve({ value, expiresAt }); await settle(); },
    async admit(actor = "merchant-a", ms = 100_000) {
      await this.answer(admitted(actor, ms));
      assert.deepEqual(standings.at(-1).args, [actor]);
      await this.stand(standing(actor));
    },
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
function visible(view) {
  return view.foreground && view.enabled && view.session && view.standing &&
    view.standing.session === view.session && !view.busy;
}

test("merchant gate uses the single route boundary and no private AppState listeners", () => {
  const source = readFileSync(new URL("./merchant-admission-provider.tsx", import.meta.url), "utf8");
  const gate = readFileSync(new URL("./identity-gate.tsx", import.meta.url), "utf8");
  assert.match(source, /useEffect\(\(\) => bindRouteForeground\(Platform.OS, AppState, owner.open\)/);
  assert.doesNotMatch(gate, /createMerchantEntryAccess|bindRouteForeground|AppState/);
  assert.match(source, /useSyncExternalStore\(owner.subscribe, owner.getSnapshot, owner.getServerSnapshot\)/);
  assert.doesNotMatch(source, /AppState\.addEventListener|AppState\.currentState|setInterval|setTimeout/);
});

test("Android blur withdraws the current private workspace and late responses do not revive it", async t => {
  const h = harness(t, null);
  assert.equal(h.reads.length, 0);
  h.emit("change", "active");
  await h.admit();
  const a = h.state();
  assert.ok(visible(a));
  h.emit("blur");
  assert.equal(h.state().session, null);
  assert.equal(h.state().standing, a.standing);
  assert.equal(h.state().foreground, false);
  h.owner.signOut(a);
  assert.equal(h.leaves.length, 0);
  h.emit("change", "active");
  assert.equal(h.reads.length, 1);
  h.emit("focus");
  await h.answer(admitted("merchant-a"));
  const pending = h.standings.at(-1);
  h.emit("blur");
  assert.equal(pending.signal.aborted, true);
  pending.resolve({ value: standing("merchant-a"), expiresAt: pending.expiresAt });
  await settle();
  assert.equal(h.state().session, null);
  h.emit("focus");
  await h.admit("merchant-a");
  assert.ok(visible(h.state()));
  h.stop();
  assert.equal(h.state().foreground, false);
  assert.equal(h.listeners.size, 0);
});

test("silent current-owner revalidation withdraws a different actor before its DSH response", async t => {
  const h = harness(t);
  await h.admit();
  const old = h.state();
  t.mock.timers.tick(30_000);
  assert.ok(visible(h.state()));
  await h.answer(admitted("merchant-b"));
  assert.equal(h.state().standing, null);
  assert.equal(h.state().session, null);
  h.owner.signOut(old);
  assert.equal(h.leaves.length, 0);
  await h.stand(standing("merchant-b"));
  assert.ok(visible(h.state()));
  assert.equal(h.state().session.actorId, "merchant-b");
  const current = h.state();
  h.owner.signOut(current);
  assert.deepEqual(h.leaves[0].args, ["merchant-b"]);
  h.leaves[0].resolve();
  await settle();
  await h.answer(guest);
  assert.equal(h.state().session, null);
  assert.equal(h.state().standing, null);
});

test("same-actor silent poll may be interrupted by verified logout, never by a stale receipt", async t => {
  const h = harness(t);
  await h.admit();
  t.mock.timers.tick(30_000);
  const shown = h.state();
  h.owner.signOut(shown);
  assert.equal(h.reads.at(-1).signal.aborted, true);
  assert.deepEqual(h.leaves[0].args, ["merchant-a"]);
  h.reads.at(-1).resolve(admitted());
  h.leaves[0].reject(new IdentityClientError(409, "MERCHANT_CONTEXT_CHANGED"));
  await settle();
  assert.equal(h.state().session, null);
  assert.equal(h.state().entryState !== "confirmed", true);
  assert.equal(h.state().error.cause.code, "MERCHANT_CONTEXT_CHANGED");
  assert.equal(h.standings.length, 1);
  h.owner.signOut(shown);
  assert.equal(h.leaves.length, 1);
});

test("owner receipt cannot restore a foreign or expired verified workspace", async t => {
  const h = harness(t);
  await h.answer(admitted());
  await h.stand(standing("merchant-b"));
  assert.equal(h.state().session, null);
  await h.answer(admitted());
  assert.equal(h.state().session.actorId, "merchant-a");
  assert.equal(h.state().standingError, true);
  assert.ok(!visible(h.state()));
  h.owner.refresh(h.state());
  await h.answer(admitted("merchant-a", 10_000));
  t.mock.timers.tick(10_000);
  await h.stand(standing("merchant-a"));
  assert.equal(h.state().session, null);
  assert.ok(!visible(h.state()));
  h.owner.refresh(h.state());
  await h.answer({ enabled: false, session: null });
  assert.equal(h.state().enabled, false);
  h.owner.requestCode(h.state());
  assert.equal(h.codes.length, 0);
});

test("invalid local phone is not an Identity denial and never dispatches", async t => {
  const h = harness(t);
  await h.answer(guest);
  h.owner.setPhone(h.state(), "wrong");
  h.owner.requestCode(h.state());
  assert.equal(h.codes.length, 0);
  assert.deepEqual(h.state().error, { kind: "input", field: "phone" });
  assert.equal(merchantEntryErrorMessage(h.state().error), "أدخل رقم هاتف يمنيًا صالحًا.");
  h.owner.setPhone(h.state(), "771234567");
  assert.equal(h.state().error, null);
  h.owner.requestCode(h.state());
  h.codes.at(-1).reject(new IdentityClientError(400, "INVALID_REQUEST"));
  await settle();
  assert.equal(h.state().error.kind, "operation");
  assert.equal(h.state().error.operation, "request");
  assert.equal(h.state().error.cause.code, "INVALID_REQUEST");
});

test("invalid verification input is described without dispatch and correction clears it", async t => {
  const h = harness(t);
  await h.answer(guest);
  await h.enterCode();
  h.owner.setCode(h.state(), "abc");
  h.owner.verify(h.state());
  assert.equal(h.verifies.length, 0);
  assert.deepEqual(h.state().error, { kind: "input", field: "code" });
  assert.equal(merchantEntryErrorMessage(h.state().error), "أدخل رمز التحقق المكوّن من ستة أرقام.");
  h.owner.setCode(h.state(), "123456");
  assert.equal(h.state().error, null);
  h.owner.verify(h.state());
  h.verifies.at(-1).reject(new IdentityClientError(401, "UNAUTHORIZED"));
  await settle();
  assert.equal(h.state().error.operation, "verify");
  assert.equal(h.state().error.cause.code, "UNAUTHORIZED");
});

test("guest proof and old input callbacks cannot cross focus loss or verification actor substitution", async t => {
  const h = harness(t);
  await h.answer(guest);
  h.owner.setPhone(h.state(), "wrong");
  h.owner.requestCode(h.state());
  assert.equal(h.codes.length, 0);
  const first = h.state();
  await h.enterCode("first");
  const old = h.state();
  h.owner.verify(old);
  h.emit("blur");
  h.emit("focus");
  await h.answer(guest);
  h.verifies[0].resolve(session());
  await settle();
  h.owner.setPhone(first, "733333333");
  assert.equal(h.state().phone, "");
  await h.enterCode("second");
  h.owner.setCode(old, "999999");
  assert.equal(h.state().code, "123456");
  h.owner.verify(h.state());
  h.verifies[1].resolve(session());
  await settle();
  await h.answer(admitted("merchant-b"));
  assert.equal(h.state().session, null);
  assert.equal(h.state().error.cause.code, "MERCHANT_CONTEXT_CHANGED");
  assert.equal(h.standings.length, 0);
});

test("approved phone proof is consumed and only matching current DSH standing admits workspace", async t => {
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
  assert.equal(h.state().ticket, "");
  await h.enterCode("new");
  h.owner.verify(h.state());
  h.verifies[1].resolve(session());
  await settle();
  assert.equal(h.state().ticket, "");
  await h.admit();
  assert.ok(visible(h.state()));
  assert.equal(h.state().phone, "");
});

test("timeouts release route presentation without replaying credential operations", async t => {
  const h = harness(t);
  t.mock.timers.tick(20_000);
  assert.equal(h.reads[0].signal.aborted, true);
  h.reads[0].resolve(admitted());
  await settle();
  assert.equal(h.state().error.cause.code, "OWNER_UNAVAILABLE");
  assert.equal(h.state().session, null);
  h.owner.refresh(h.state());
  await h.admit("merchant-a", 120_000);
  h.owner.signOut(h.state());
  t.mock.timers.tick(20_000);
  assert.equal(h.leaves[0].signal.aborted, true);
  assert.equal(h.state().error.cause.code, "OPERATION_RESULT_UNKNOWN");
  h.leaves[0].resolve();
  await settle();
  assert.equal(h.leaves.length, 1);
  assert.equal(h.state().session, null);
});

test("current installed recovery is explicit; ordinary guest never revokes a credential", async t => {
  const h = harness(t);
  await h.answer(guest);
  h.owner.signOut(h.state());
  assert.equal(h.leaves.length, 0);
  await h.enterCode();
  h.owner.verify(h.state());
  h.verifies[0].reject(new IdentityClientError(409, "SIGN_OUT_REQUIRED"));
  await settle();
  assert.equal(h.state().entryState !== "confirmed", true);
  assert.equal(h.state().ticket, "");
  h.owner.signOut(h.state());
  assert.deepEqual(h.leaves[0].args, [null]);
  h.leaves[0].resolve();
  await settle();
  await h.answer(guest);
  assert.equal(h.state().entryState !== "confirmed", false);
});

test("merchant owner denial discards private standing; temporary DSH failure only conceals it", async t => {
  const h = harness(t);
  await h.admit();
  const old = h.state().standing;
  h.owner.refresh(h.state());
  await h.answer(admitted());
  h.standings.at(-1).reject(new MerchantStandingError(503, "OWNER_UNAVAILABLE"));
  await settle();
  assert.equal(h.state().session, null);
  await h.answer(admitted());
  assert.equal(h.state().standing, old);
  assert.ok(!visible(h.state()));
  h.owner.refresh(h.state());
  await h.answer(admitted());
  h.standings.at(-1).reject(new IdentityClientError(403, "FORBIDDEN"));
  await settle();
  assert.equal(h.state().session, null);
  assert.equal(h.state().standing, null);
});

test("invalid issued role consumes the phone proof; a delayed deadline cannot admit an owner result", async t => {
  const h = harness(t);
  await h.answer(guest);
  await h.enterCode();
  h.owner.verify(h.state());
  h.verifies[0].resolve({ ...session(), role: "customer" });
  await settle();
  assert.equal(h.state().ticket, "");
  assert.equal(h.state().error.cause.code, "PHONE_CHALLENGE_CONSUMED");
  assert.equal(h.state().entryState !== "confirmed", true);
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  h.owner.refresh(h.state());
  clock = 20_000;
  h.reads.at(-1).reject(new Error("late failure"));
  await settle();
  assert.equal(h.state().error.cause.code, "OWNER_UNAVAILABLE");
  assert.equal(h.state().session, null);
});

test("expiry withdraws a rendered workspace and refuses a command before the timer fires", async t => {
  const h = harness(t);
  const publications = [];
  const stop = h.owner.subscribe(() => publications.push(h.state()));
  assert.equal(h.owner.getServerSnapshot().foreground, false);
  await h.admit("merchant-a", 10_000);
  const old = h.state();
  assert.ok(Object.isFrozen(old));
  assert.equal(publications.at(-1), old);
  stop();
  t.mock.timers.setTime(start + 10_001);
  h.owner.signOut(old);
  assert.equal(h.leaves.length, 0);
  assert.equal(h.state().session, null);
  assert.equal(h.reads.length, 2);
  assert.equal(publications.at(-1), old);
  await h.answer(guest);
});

test("a newly focused route cannot be interrupted by retained stop callbacks", async t => {
  const h = harness(t);
  await h.admit();
  const oldDispose = h.stop;
  const nextDispose = h.focus();
  t.after(nextDispose);
  oldDispose();
  assert.equal(h.state().foreground, true);
  await h.admit("merchant-b");
  assert.ok(visible(h.state()));
  nextDispose();
  assert.equal(h.state().foreground, false);
});

test("expiry aborts a pending silent read and starts a fresh concealed owner read", async t => {
  const h = harness(t);
  await h.admit("merchant-a", 35_000);
  t.mock.timers.tick(30_000);
  const pending = h.reads.at(-1);
  assert.ok(visible(h.state()));
  t.mock.timers.tick(5_000);
  assert.equal(pending.signal.aborted, true);
  assert.equal(h.state().session, null);
  assert.equal(h.reads.length, 3);
  pending.resolve(admitted("merchant-b"));
  await settle();
  await h.answer(guest);
  assert.equal(h.state().standing, null);
});

test("DSH Store denial drops the previous private projection without inventing Identity denial", async t => {
  const h = harness(t);
  await h.admit();
  h.owner.refresh(h.state());
  await h.answer(admitted());
  h.standings.at(-1).reject(new MerchantStandingError(403, "STORE_ACCESS_DENIED"));
  await settle();
  assert.equal(h.reads.length, 2);
  assert.equal(h.state().session.actorId, "merchant-a");
  assert.equal(h.state().standing, null);
  assert.ok(!visible(h.state()));
  h.owner.refresh(h.state());
  await h.answer({ enabled: false, session: session() });
  assert.equal(h.state().session, null);
  assert.equal(h.state().error.cause.code, "OWNER_RESPONSE_INVALID");
});

test("retiring the route during concealment cannot dispatch logout in the replacement visit", async t => {
  const h = harness(t);
  await h.admit();
  const expected = h.state();
  let replaced = false;
  const unsubscribe = h.owner.subscribe(() => {
    if (replaced || h.state().session !== null) return;
    replaced = true;
    h.stop();
    const next = h.focus();
    t.after(next);
  });
  t.after(unsubscribe);
  h.owner.signOut(expected);
  assert.ok(replaced);
  assert.equal(h.leaves.length, 0);
  await h.admit("merchant-b");
  assert.ok(visible(h.state()));
});

test("cold-start recoverable admission can explicitly reconcile without prior enabled receipt", async t => {
  const h = harness(t);
  h.reads[0].reject(new IdentityClientError(409, "SIGN_OUT_REQUIRED"));
  await settle();
  assert.equal(h.state().enabled, null);
  assert.equal(h.state().entryState !== "confirmed", true);
  h.owner.requestCode(h.state());
  assert.equal(h.codes.length, 0);
  h.owner.signOut(h.state());
  assert.equal(h.leaves.length, 1);
  assert.deepEqual(h.leaves[0].args, [null]);
  h.leaves[0].resolve();
  await settle();
  await h.answer(guest);
  assert.equal(h.state().entryState !== "confirmed", false);
});

test("unverified installed binding never dispatches logout or new admission", async t => {
  const h = harness(t);
  await h.answer(guest);
  h.owner.refresh(h.state());
  h.reads.at(-1).reject(new IdentityClientError(400, "SESSION_BINDING_UNVERIFIED"));
  await settle();
  const blocked = h.state();
  h.owner.signOut(blocked);
  h.owner.requestCode(blocked);
  assert.equal(h.leaves.length, 0);
  assert.equal(h.codes.length, 0);
  assert.equal(blocked.entryState, "unbound");
  assert.equal(blocked.session, null);
  t.mock.timers.tick(30_000);
  h.owner.signOut(h.state());
  assert.equal(h.leaves.length, 0);
  h.reads.at(-1).reject(new IdentityClientError(503, "OWNER_UNAVAILABLE"));
  await settle();
  assert.equal(h.state().entryState, "unbound");
});


test("an expired Identity receipt cannot be republished when DSH standing fails", async t => {
  const h = harness(t);
  await h.answer(admitted("merchant-a", 10_000));
  t.mock.timers.setTime(start + 10_000);
  h.standings.at(-1).reject(new MerchantStandingError(503, "OWNER_UNAVAILABLE"));
  await settle();
  assert.equal(h.state().session, null);
  assert.equal(h.state().standing, null);
  assert.notEqual(h.state().entryState, "confirmed");
  assert.equal(h.state().busy, false);
});

test("a failed DSH projection cannot republish expired Identity after prior standing", async t => {
  const h = harness(t);
  await h.admit();
  h.owner.refresh(h.state());
  await h.answer(admitted("merchant-a", 10_000));
  t.mock.timers.setTime(start + 10_001);
  h.standings.at(-1).reject(new MerchantStandingError(403, "STORE_ACCESS_DENIED"));
  await settle();
  assert.equal(h.state().session, null);
  assert.equal(h.state().standing, null);
  assert.notEqual(h.state().entryState, "confirmed");
});


test("malformed role proof withdraws the old Store projection without treating it as owner denial", async t => {
  const h = harness(t);
  await h.admit();
  h.owner.refresh(h.state());
  await h.answer({ enabled: true, session: { ...session(), role: "customer" } });
  assert.equal(h.state().session, null);
  assert.equal(h.state().standing, null);
  assert.equal(h.state().error.cause.code, "OWNER_RESPONSE_INVALID");
  assert.equal(h.standings.length, 1);
});


test("standing read refuses transport evidence that invalidates the original Identity context", async t => {
  for (const cause of [
    new DshPublicError(403, "MERCHANT_CONTEXT_CHANGED"),
    new DshPublicError(0, "OWNER_RESPONSE_STALE"),
    new MerchantStandingError(403, "MERCHANT_CONTEXT_CHANGED"),
    new MerchantStandingError(0, "OWNER_RESPONSE_STALE"),
    new IdentityClientError(409, "SESSION_BINDING_UNVERIFIED"),
  ]) {
    await t.test(`${cause.name} ${cause.code}`, async sub => {
      const h = harness(sub);
      await h.admit();
      h.owner.refresh(h.state());
      await h.answer(admitted());
      h.standings.at(-1).reject(cause);
      await settle();
      assert.equal(h.state().session, null);
      assert.equal(h.state().standing, null);
      assert.notEqual(h.state().entryState, "confirmed");
      assert.equal(h.state().error.cause.code, cause.code);
      assert.equal(h.reads.length, 2);
    });
  }
});

test("ambiguous Store failure withdraws earlier admission until same-actor Identity is confirmed", async t => {
  const h = harness(t);
  await h.admit();
  const prior = h.state().standing;
  t.mock.timers.tick(30_000);
  await h.answer(admitted("merchant-a", 100_000));
  h.standings.at(-1).reject(new MerchantStandingError(503, "OWNER_UNAVAILABLE"));
  await settle();
  assert.equal(h.state().session, null);
  assert.equal(h.state().standing, prior);
  assert.equal(h.reads.length, 3);
  await h.answer(admitted("merchant-a", 150_000));
  assert.equal(h.state().session.sessionExpiresAt, session("merchant-a", 100_000).sessionExpiresAt);
  assert.equal(h.state().standingError, true);
  assert.ok(!visible(h.state()));
});

test("ambiguous Store failure cannot retain old scope after Identity changes during readback", async t => {
  const h = harness(t);
  await h.admit();
  h.owner.refresh(h.state());
  await h.answer(admitted());
  h.standings.at(-1).reject(new MerchantStandingError(503, "OWNER_UNAVAILABLE"));
  await settle();
  assert.equal(h.state().session, null);
  assert.equal(h.reads.length, 3);
  await h.answer(admitted("merchant-b"));
  assert.equal(h.state().session, null);
  assert.equal(h.state().standing, null);
  assert.equal(h.state().error.cause.code, "MERCHANT_CONTEXT_CHANGED");
});


test("ambiguous readback uses the earlier Identity expiry and refuses detached or absent proof", async t => {
  await t.test("shorter current receipt", async sub => {
    const h = harness(sub);
    await h.answer(admitted("merchant-a", 100_000));
    h.standings.at(-1).reject(new MerchantStandingError(503, "OWNER_UNAVAILABLE"));
    await settle();
    await h.answer(admitted("merchant-a", 70_000));
    assert.equal(h.state().session.sessionExpiresAt, session("merchant-a", 70_000).sessionExpiresAt);
    assert.equal(h.state().standingError, true);
  });
  await t.test("original receipt expires while checking", async sub => {
    const h = harness(sub);
    await h.answer(admitted("merchant-a", 10_000));
    h.standings.at(-1).reject(new MerchantStandingError(503, "OWNER_UNAVAILABLE"));
    await settle();
    sub.mock.timers.setTime(start + 10_000);
    await h.answer(admitted("merchant-a", 100_000));
    assert.equal(h.state().session, null);
    assert.equal(h.state().error.cause.code, "OWNER_RESPONSE_STALE");
  });
  await t.test("owner has no current session", async sub => {
    const h = harness(sub);
    await h.admit();
    h.owner.refresh(h.state());
    await h.answer(admitted());
    h.standings.at(-1).reject(new MerchantStandingError(503, "OWNER_UNAVAILABLE"));
    await settle();
    await h.answer(guest);
    assert.equal(h.state().session, null);
    assert.equal(h.state().standing, null);
    assert.equal(h.state().error.cause.code, "MERCHANT_CONTEXT_CHANGED");
  });
  await t.test("route retired before receipt", async sub => {
    const h = harness(sub);
    await h.answer(admitted());
    h.standings.at(-1).reject(new MerchantStandingError(503, "OWNER_UNAVAILABLE"));
    await settle();
    const pending = h.reads.at(-1);
    h.emit("blur");
    assert.equal(pending.signal.aborted, true);
    h.emit("focus");
    pending.resolve(admitted());
    await settle();
    assert.equal(h.state().session, null);
    await h.admit("merchant-b");
    assert.equal(h.state().session.actorId, "merchant-b");
  });
});

test("entry rejects an invalid browser family before reading Store standing", async t => {
  const h = harness(t);
  const valid = "11111111-1111-4111-a111-111111111111";
  await h.answer({ enabled: true, session: { ...session(), familyId: valid + "\n" } });
  assert.equal(h.standings.length, 0);
  assert.equal(h.state().session, null);
  assert.equal(h.state().error?.cause?.code, "OWNER_RESPONSE_INVALID");
  h.owner.refresh(h.state());
  await h.answer({ enabled: true, session: { ...session(), familyId: valid } });
  assert.equal(h.standings.length, 1);
  await h.stand(standing("merchant-a"));
  assert.equal(h.state().session.familyId, valid);
});

test("an elapsed Merchant session cannot regain workspace or logout authority after clock rollback", async t => {
  let mono = 0;
  t.mock.method(performance, "now", () => mono);
  const h = harness(t);
  await h.admit("merchant-a", 1000);
  const old = h.state();
  const { merchantWorkspaceAdmitted } = await import("./entry-access.ts");
  assert.equal(merchantWorkspaceAdmitted(old), true);
  mono = 1001;
  t.mock.timers.setTime(start - 10000);
  assert.equal(merchantWorkspaceAdmitted(old), false);
  h.owner.signOut(old);
  assert.equal(h.leaves.length, 0);
  assert.equal(h.state().session, null);
});

test("registration form identity and command admission belong to the original workspace visit", () => {
  const source = readFileSync(new URL("../onboarding/merchant-store-registration.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(source, /key=\{JSON\.stringify\(\[actorId, view\.session\.familyId\]\)\}/);
  assert.match(source, /sameMerchantActorVisit\(/);
  assert.match(source, /if \(!current\(\) \|\| !openedAttempt/);
  assert.match(source, /assertCurrent\(controller\);\s*dispatched = true;/);
  assert.match(source, /assertCurrent\(controller\);\s*const receipt = await readMerchantStoreRegistrationReceipt/);
});

test("canonical actor visit rejects same-family replacement and elapsed original receipt", async t => {
  const { merchantActorVisit, sameMerchantActorVisit } = await import("./entry-access.ts");
  let mono = 0;
  t.mock.method(performance, "now", () => mono);
  const h = harness(t);
  await h.admit("merchant-a", 1000);
  const first = h.state();
  const original = merchantActorVisit(first, "merchant-a");
  assert.ok(original);
  assert.equal(sameMerchantActorVisit(original, merchantActorVisit(first, "merchant-a")), true);
  assert.equal(sameMerchantActorVisit(original, merchantActorVisit({...first,visit:{}}, "merchant-a")), false);
  assert.equal(merchantActorVisit(first, "foreign"), null);
  const renewed = {...first.session,sessionExpiresAt:new Date(start+120000).toISOString()};
  const later = {...first,session:renewed,standing:{...first.standing,session:renewed}};
  assert.equal(sameMerchantActorVisit(original, merchantActorVisit(later,"merchant-a")), true);
  mono=1001;
  assert.equal(sameMerchantActorVisit(original, merchantActorVisit(later,"merchant-a")), false);
});

test("identity gate directly owns its only public shell", () => {
  const source = readFileSync(new URL("./identity-gate.tsx", import.meta.url), "utf8");
  assert.equal(existsSync(new URL("../navigation/merchant-entry-shell.tsx", import.meta.url)), false);
  assert.doesNotMatch(source, /MerchantEntryShell/);
  assert.match(source, /<SafeAreaView style=\{\{ flex: 1, backgroundColor: theme.background \}\}>/);
  assert.match(source, /pointerEvents=\{workspaceVisible \? "auto" : "none"\}/);
  assert.match(source, /accessibilityElementsHidden=\{!workspaceVisible\}/);
});

test("entry admission rejects a corrupt initial elapsed window before Identity dispatch", async t => {
  t.mock.method(performance, "now", () => -100);
  const h = harness(t);
  await settle();
  assert.equal(h.reads.length, 0);
  assert.equal(h.standings.length, 0);
  assert.equal(h.state().session, null);
  assert.equal(h.state().busy, false);
});

test("joined Store admission cannot retain the longer initiating lifetime", async t => {
  let mono = 0;
  t.mock.method(performance, "now", () => mono);
  const h = harness(t);
  await h.answer(admitted("merchant-a", 100000));
  await h.stand(standing("merchant-a"), start + 1000);
  const view = h.state();
  assert.ok(visible(view));
  assert.equal(view.session.sessionExpiresAt, new Date(start + 1000).toISOString());
  assert.equal(view.standing.session, view.session);
  const { merchantWorkspaceAdmitted } = await import("./entry-access.ts");
  mono = 1001;
  t.mock.timers.setTime(start - 10000);
  assert.equal(merchantWorkspaceAdmitted(view), false);
  h.owner.signOut(view);
  assert.equal(h.leaves.length, 0);
  assert.equal(h.state().session, null);
});

test("joined Store admission rejects elapsed or noncanonical settlement bounds", async t => {
  for (const bound of [start, NaN, Infinity, start + 0.5]) {
    await t.test(String(bound), async child => {
      const h = harness(child);
      await h.answer(admitted());
      await h.stand(standing("merchant-a"), bound);
      assert.equal(h.state().session, null);
      assert.equal(h.state().standing, null);
      assert.equal(h.state().error?.cause?.code, "OWNER_RESPONSE_STALE");
    });
  }
});

test("forward wall expiry observed by Merchant browser admission cannot be undone by rollback", async t => {
  const { requireMerchantBrowserSession } = await import("./entry-access.ts");
  let wall = start;
  t.mock.method(Date, "now", () => wall);
  t.mock.method(performance, "now", () => 100);
  const receipt = { ...session("merchant-a", 500), familyId: "01234567-89ab-4def-8123-456789abcdef" };
  assert.equal(requireMerchantBrowserSession("merchant-a", receipt).actorId, "merchant-a");
  wall = start + 1000;
  assert.throws(() => requireMerchantBrowserSession("merchant-a", receipt));
  wall = start;
  assert.throws(() => requireMerchantBrowserSession("merchant-a", receipt));
});

// A presentation must preserve the original Identity observation when its
// joined owner receipt or subsequent readback shortens the session.
for (const browser of [false, true]) for (const ambiguous of [false, true]) {
  test(`Merchant retains initiating receipt clock: browser=${browser}, ambiguous=${ambiguous}`, async t => {
    const { identitySessionClock } = await import("@bthwani/identity");
    const h = harness(t);
    let observed = start;
    const family = browser ? { familyId: "01234567-89ab-4def-8123-456789abcdef" } : {};
    const original = { ...session("merchant-a", 100000), ...family };
    identitySessionClock(original, () => observed);
    await h.answer({ enabled: true, session: original });
    assert.equal(h.standings.length, 1);
    if (ambiguous) {
      h.standings.at(-1).reject(new MerchantStandingError(503, "OWNER_UNAVAILABLE"));
      await settle();
      assert.equal(h.reads.length, 2);
      observed = start + 100001;
      await h.answer({ enabled: true, session: { ...session("merchant-a", 30000), ...family } });
    } else {
      observed = start + 40000;
      await h.stand(standing("merchant-a"), start + 30000);
    }
    assert.equal(h.state().session, null);
    assert.equal(h.state().standing, null);
    assert.equal(h.state().error?.cause?.code, "OWNER_RESPONSE_STALE");
  });
}

test("shortened Merchant receipts keep the original clock after publication", async t => {
  const { identitySessionClock } = await import("@bthwani/identity");
  const { merchantWorkspaceAdmitted } = await import("./entry-access.ts");
  for (const browser of [false, true]) await t.test(String(browser), async child => {
    const h = harness(child);
    let observed = start;
    const family = browser ? { familyId: "01234567-89ab-4def-8123-456789abcdef" } : {};
    const original = { ...session("merchant-a", 100000), ...family };
    identitySessionClock(original, () => observed);
    await h.answer({ enabled: true, session: original });
    await h.stand(standing("merchant-a"), start + 30000);
    const view = h.state();
    assert.ok(visible(view));
    assert.equal(view.session.familyId, family.familyId);
    observed = start + 30001;
    assert.equal(merchantWorkspaceAdmitted(view), false);
    h.owner.signOut(view);
    assert.equal(h.leaves.length, 0);
    assert.equal(h.state().session, null);
  });
});

test("actual foreground loss permanently withdraws the admitted Merchant visit before platform events", async t => {
  const { merchantWorkspaceAdmitted, merchantActorVisit } = await import("./entry-access.ts");
  const h = harness(t);
  await h.admit();
  const original = h.state();
  assert.equal(merchantWorkspaceAdmitted(original), true);
  h.native.currentState = "background";
  assert.equal(h.state().foreground, false);
  assert.equal(h.state().session, null);
  assert.equal(merchantWorkspaceAdmitted(original), false);
  assert.equal(merchantActorVisit(original, "merchant-a"), null);
  h.native.currentState = "active";
  assert.equal(h.state().foreground, false);
  h.owner.signOut(original);
  assert.equal(h.leaves.length, 0);
  h.emit("change", "active");
  await h.admit();
  assert.notEqual(h.state().visit, original.visit);
  assert.equal(merchantWorkspaceAdmitted(h.state()), true);
  assert.equal(merchantWorkspaceAdmitted(original), false);
});

test("Merchant operation settlement rechecks original elapsed and platform authority through retirement", async t => {
  for (const phase of ["clear", "install", "background", "failure", "replace"]) await t.test(phase, async child => {
    let mono = 100, disrupting = false;
    child.mock.method(performance, "now", () => mono);
    const h = harness(child);
    const original = h.state().visit;
    const clearFake = globalThis.clearTimeout, setFake = globalThis.setTimeout;
    function disrupt() {
      disrupting = false;
      if (phase === "background") h.native.currentState = "background";
      else if (phase === "replace") {
        h.emit("blur");
        h.emit("focus");
      } else mono = 20100;
    }
    child.mock.method(globalThis, "clearTimeout", timer => {
      clearFake(timer);
      if (disrupting && phase !== "install") disrupt();
    });
    child.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => {
      if (disrupting && phase === "install") disrupt();
      return setFake(callback, delay, ...args);
    });
    const published = [];
    const off = h.owner.subscribe(() => published.push(h.state()));
    child.after(off);
    await h.answer(admitted());
    disrupting = true;
    if (phase === "failure") {
      h.standings.at(-1).reject(new IdentityClientError(403, "FORBIDDEN"));
      await settle();
    } else await h.stand(standing("merchant-a"));
    assert.equal(h.state().session, null);
    assert.equal(published.some(value => value.session !== null), false);
    if (phase === "replace") {
      assert.notEqual(h.state().visit, original);
      await h.admit();
    } else if (phase === "background") {
      assert.equal(h.state().foreground, false);
      h.emit("change", "active");
      await h.admit();
    } else {
      assert.equal(h.state().busy, false);
      assert.equal(h.state().error?.cause?.code, "OWNER_UNAVAILABLE");
      h.owner.refresh(h.state());
      await h.admit();
    }
    assert.ok(visible(h.state()));
  });
});

test("the actual Store lease consumes immutable standing and cannot revive on unnotified foreground loss", async t => {
  const { createMerchantStoreViewLifetime } = await import("./store-view-lifetime.ts");
  const h = harness(t);
  await h.answer(admitted());
  const row = { id: "store-a", name: "Store A", relation: "MARKETPLACE", published: false };
  await h.stand({ actorId: "merchant-a", stores: [row] });
  const bound = h.state();
  assert.equal(Reflect.set(bound.standing, "value", { actorId: "merchant-a", stores: [] }), false);
  assert.equal(Reflect.set(bound.standing.value.stores[0], "published", true), false);
  const lifetime = createMerchantStoreViewLifetime("merchant-a", row.id);
  const stop = lifetime.bindWorkspace(h.owner);
  t.after(stop);
  const first = lifetime.getSnapshot();
  assert.ok(first);
  const pending = first.request();
  h.native.currentState = "background";
  assert.equal(lifetime.getSnapshot(), null);
  assert.equal(first.current(), false);
  assert.equal(first.request().signal.aborted, true);
  h.native.currentState = "active";
  assert.equal(lifetime.getSnapshot(), null);
  h.emit("change", "active");
  assert.equal(pending.signal.aborted, true);
  await h.answer(admitted());
  await h.stand({ actorId: "merchant-a", stores: [row] });
  assert.notEqual(lifetime.getSnapshot(), first);
  assert.equal(lifetime.getSnapshot().store().published, false);
});
