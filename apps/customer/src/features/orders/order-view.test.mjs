import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { DshPublicError } from "@bthwani/dsh";
import { IdentityClientError } from "@bthwani/identity";
import { createOrderView, hiddenOrderView, readOrderDetailTarget } from "./order-view.ts";

test("order feature consumes the canonical presentation owner without a private deadline engine", () => {
  const source = readFileSync(new URL("./order-view.ts", import.meta.url), "utf8");
  assert.match(source, /createPrivatePresentationScope\(/);
  assert.doesNotMatch(source, /createIdentityExpiryClock|scheduleCustomerEvidenceExpiry|CancelEvidenceExpiry/);
});

const now = Date.parse("2026-12-03T00:00:00Z");
const actor = "customer-a";
const id = n => "order-".concat(n.toString(16).padStart(32, "0"));
const row = n => ({ orderId: id(n), storeId: "store-a", confirmedAt: "2026-12-03T00:00:00Z" });
const receipt = (rows, cursor, actorId = actor, expiresAt = now + 60000) => ({
  value: { actorId, content: { kind: "list", page: { actorId, orders: rows,
    ...(cursor ? { nextCursor: cursor } : {}) } } }, expiresAt,
});
const detail = (orderId = id(1), storeId = "store-a") => ({ value: {
  actorId: actor, content: { kind: "detail", preparation: { orderId, storeId, fulfillmentMode: "CUSTOMER_PICKUP",
    stage: "READY_FOR_PICKUP", version: 4 } },
}, expiresAt: now + 60000 });
const session = (actorId = actor, expiresAt = now + 60000) => ({ actorId, sessionExpiresAt: new Date(expiresAt).toISOString() });
const settle = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; };

function harness(t, overrides = {}) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now });
  let active = false;
  let state = hiddenOrderView;
  let observer;
  const calls = [], verifies = [], queue = [];
  const view = createOrderView({
    target: { kind: "list" }, active: () => active,
    read(target, signal, expected, after, familyId) {
      calls.push({ target, signal, expected, after, familyId });
      return Promise.resolve(queue.shift() ?? receipt([row(2)], id(2)));
    },
    verify(signal, expected, familyId) { verifies.push({ signal, expected, familyId }); return Promise.resolve(session()); },
    ...overrides,
  }, next => { state = next; observer?.(next); });
  t.after(view.stop);
  return { view, calls, verifies, queue, state: () => state,
    observe(fn) { observer = fn; }, focus(value) { active = value; view.sync(); },
    tick(ms) { t.mock.timers.tick(ms); },
  };
}

test("order presentation distinguishes contracted session/permission denial from unavailable evidence", async t => {
  const cases = [
    [new IdentityClientError(401, "UNAUTHORIZED"), "session-required"],
    [new DshPublicError(401, "UNAUTHORIZED"), "session-required"],
    [new IdentityClientError(409, "SESSION_CONTEXT_CHANGED"), "session-required"],
    [new IdentityClientError(403, "FORBIDDEN"), "denied"],
    [new DshPublicError(403, "FORBIDDEN"), "denied"],
    [new IdentityClientError(503, "OWNER_UNAVAILABLE"), "unavailable"],
    [new DshPublicError(503, "OWNER_UNAVAILABLE"), "unavailable"],
    [new DshPublicError(401, "UNEXPECTED"), "unavailable"],
    [Object.assign(new Error("untrusted"), { status: 401, code: "UNAUTHORIZED" }), "unavailable"],
  ];
  for (const [error, kind] of cases) {
    const h = harness(t);
    h.queue.push(Promise.reject(error));
    h.focus(true);
    await settle();
    assert.deepEqual(h.state(), { kind });
    h.view.stop();
    t.mock.timers.reset();
  }
});

test("order refusal retires private content during continuation and revalidation", async t => {
  const h = harness(t);
  h.focus(true);
  await settle();
  const original = h.state();
  h.queue.push(Promise.reject(new DshPublicError(403, "FORBIDDEN")));
  h.view.more(original);
  await settle();
  assert.deepEqual(h.state(), { kind: "denied" });
  assert.equal(h.view.visible(original), hiddenOrderView);
  assert.equal(h.view.canOpen(original, id(2), "store-a"), false);
  h.view.stop();
  t.mock.timers.reset();

  const v = harness(t, { verify: async () => { throw new IdentityClientError(401, "UNAUTHORIZED"); } });
  v.focus(true);
  await settle();
  const before = v.state();
  v.tick(15000);
  await settle();
  assert.deepEqual(v.state(), { kind: "session-required" });
  assert.equal(v.view.visible(before), hiddenOrderView);
  assert.equal(v.view.canOpen(before, id(2), "store-a"), false);
});

test("foreground admission, pagination and account-bound cursor", async t => {
  const h = harness(t);
  h.view.sync();
  h.view.refresh();
  assert.equal(h.calls.length, 0);
  h.focus(true);
  h.view.sync();
  await settle();
  assert.equal(h.calls.length, 1);
  const first = h.state();
  assert.equal(first.kind, "ready");
  assert.equal(h.view.visible(first), first);
  h.queue.push(receipt([row(1)], undefined, actor, now + 45000));
  h.view.more(first);
  h.view.more(first);
  await settle();
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[1].expected, actor);
  assert.equal(h.calls[1].after, id(2));
  assert.deepEqual(h.state().content.page.orders, [row(2), row(1)]);
  assert.equal(h.state().expiresAt, now + 45000);
  assert.equal(h.view.visible(first), hiddenOrderView);
  h.focus(false);
  assert.deepEqual(h.state(), hiddenOrderView);
  h.view.more(first);
  assert.equal(h.calls.length, 2);
});

test("late response cannot escape a retired foreground scope or replace its successor", async t => {
  const h = harness(t);
  const pending = deferred();
  h.queue.push(pending.promise);
  h.focus(true);
  await settle();
  h.focus(false);
  assert.equal(h.calls[0].signal.aborted, true);
  h.queue.push(receipt([row(3)], undefined, "customer-b"));
  h.focus(true);
  await settle();
  const successor = h.state();
  pending.resolve(receipt([row(1)]));
  await settle();
  assert.equal(h.state(), successor);
  assert.equal(successor.actorId, "customer-b");
  assert.deepEqual(successor.content.page.orders, [row(3)]);
});

test("expired or foreign continuation and repeated rows remove all private display", async t => {
  for (const next of [receipt([row(2)]), receipt([row(1)], id(2)),
    receipt([row(1)], undefined, "customer-b"), receipt([row(1)], undefined, actor, now)]) {
    const h = harness(t);
    h.focus(true);
    await settle();
    h.queue.push(next);
    h.view.more(h.state());
    await settle();
    assert.deepEqual(h.state(), { kind: "unavailable" });
    h.view.stop();
    t.mock.timers.reset();
  }
});

test("revocation, expiry and polling never extend an admitted receipt", async t => {
  const h = harness(t, { verify: async () => session("customer-b") });
  h.focus(true);
  await settle();
  const old = h.state();
  h.tick(15000);
  await settle();
  assert.deepEqual(h.state(), { kind: "unavailable" });
  assert.equal(h.view.visible(old), hiddenOrderView);
  h.view.stop();
  t.mock.timers.reset();
  const e = harness(t, { verify: async () => session(actor, now + 120000) });
  e.focus(true);
  await settle();
  e.tick(15000);
  await settle();
  assert.equal(e.state().expiresAt, now + 60000);
  e.tick(45000);
  await settle();
  assert.notEqual(e.state().kind, "ready");
});

test("detail requires exact Store and Order response and is never a payment receipt", async t => {
  const h = harness(t, { target: { kind: "detail", storeId: "store-a", orderId: id(1) } });
  h.queue.push(detail());
  h.focus(true);
  await settle();
  assert.equal(h.state().content.preparation.stage, "READY_FOR_PICKUP");
  h.queue.push(detail(id(2)));
  h.view.refresh();
  await settle();
  assert.deepEqual(h.state(), { kind: "unavailable" });
  h.queue.push(detail(id(1), "store-b"));
  h.view.refresh();
  await settle();
  assert.deepEqual(h.state(), { kind: "unavailable" });
});

test("reentrant concealment prevents dispatch after loading publication", async t => {
  const h = harness(t);
  h.observe(next => { if (next.kind === "loading") { h.observe(undefined); h.focus(false); } });
  h.focus(true);
  await settle();
  assert.equal(h.calls.length, 0);
  assert.deepEqual(h.state(), hiddenOrderView);
  h.focus(true);
  await settle();
  assert.equal(h.calls.length, 1);
  h.observe(next => { if (next.kind === "ready" && next.busy) { h.observe(undefined); h.focus(false); } });
  h.view.more(h.state());
  await settle();
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.state(), hiddenOrderView);
});

test("a page that expires during busy publication cannot dispatch a continuation", async t => {
  const h = harness(t);
  h.focus(true);
  await settle();
  h.observe(next => {
    if (next.kind === "ready" && next.busy) {
      h.observe(undefined);
      t.mock.timers.setTime(next.expiresAt);
    }
  });
  h.view.more(h.state());
  await settle();
  assert.equal(h.calls.length, 1);
  assert.equal(h.state().kind, "unavailable");
});

test("order navigation admits only a row from the current foreground receipt", async t => {
  const h = harness(t);
  h.focus(true);
  await settle();
  const shown = h.state();
  assert.equal(h.view.canOpen(shown, id(2), "store-a"), true);
  assert.equal(h.view.canOpen(shown, id(2), "store-b"), false);
  assert.equal(h.view.canOpen(shown, id(1), "store-a"), false);
  t.mock.timers.setTime(shown.expiresAt);
  assert.equal(h.view.canOpen(shown, id(2), "store-a"), false);
  h.queue.push(receipt([row(2)], undefined, "customer-b", now + 120000));
  h.view.refresh();
  await settle();
  assert.equal(h.view.canOpen(shown, id(2), "store-a"), false);
  const successor = h.state();
  assert.equal(h.view.canOpen(successor, id(2), "store-a"), true);
  h.focus(false);
  assert.equal(h.view.canOpen(successor, id(2), "store-a"), false);
});


test("pagination admits only rows older than the owner cursor boundary", async t => {
  const h = harness(t);
  const boundary = { ...row(2), confirmedAt: "2026-12-03T00:00:00.000002Z" };
  const newer = { ...row(1), confirmedAt: "2026-12-03T01:00:00.000003+01:00" };
  const older = { ...row(3), confirmedAt: "2026-12-03T01:00:00.000001+01:00" };
  h.queue.push(receipt([boundary], boundary.orderId));
  h.focus(true);
  await settle();
  h.queue.push(receipt([newer]));
  h.view.more(h.state());
  await settle();
  assert.deepEqual(h.state(), { kind: "unavailable" });
  h.queue.push(receipt([boundary], boundary.orderId));
  h.view.refresh();
  await settle();
  h.queue.push(receipt([older]));
  h.view.more(h.state());
  await settle();
  assert.deepEqual(h.state().content.page.orders, [boundary, older]);
});

test("pagination requested during session verification is retained exactly once", async t => {
  const pending = deferred();
  const h = harness(t, { verify: () => pending.promise });
  h.focus(true);
  await settle();
  const first = h.state();
  h.tick(15000);
  await settle();
  h.queue.push(receipt([row(1)], undefined));
  h.view.more(first);
  h.view.more(first);
  assert.equal(h.calls.length, 1);
  pending.resolve(session());
  await settle();
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[1].after, id(2));
  assert.deepEqual(h.state().content.page.orders, [row(2), row(1)]);
});

test("queued pagination is retired on revocation, expiry or foreground loss", async t => {
  for (const interruption of ["revocation", "expiry", "foreground"]) {
    const pending = deferred();
    const h = harness(t, { verify: () => pending.promise });
    h.focus(true);
    await settle();
    h.tick(15000);
    await settle();
    h.view.more(h.state());
    if (interruption === "foreground") h.focus(false);
    if (interruption === "expiry") h.tick(45000);
    pending.resolve(session(interruption === "revocation" ? "customer-b" : actor));
    await settle();
    assert.equal(h.calls.length, 1);
    assert.notEqual(h.state().kind, "ready");
    h.view.stop();
    t.mock.timers.reset();
  }
});

test("queued continuation uses the shortened verified expiry and survives no stale callback", async t => {
  const pending = deferred();
  const h = harness(t, { verify: () => pending.promise });
  h.focus(true);
  await settle();
  h.tick(15000);
  await settle();
  h.queue.push(receipt([row(1)]));
  h.view.more(h.state());
  assert.equal(h.state().busy, true);
  pending.resolve(session(actor, now + 20000));
  await settle();
  assert.equal(h.calls.length, 2);
  assert.equal(h.state().expiresAt, now + 20000);
  h.view.more(h.state());
  assert.equal(h.calls.length, 2);
  h.tick(5000);
  await settle();
  assert.equal(h.state().kind, "unavailable");
});

test("refresh retires a queued continuation and ignores its late verification", async t => {
  const pending = deferred();
  const h = harness(t, { verify: () => pending.promise });
  h.focus(true);
  await settle();
  h.tick(15000);
  await settle();
  h.view.more(h.state());
  h.queue.push(receipt([row(4)], undefined, "customer-b"));
  h.view.refresh();
  await settle();
  const successor = h.state();
  pending.resolve(session());
  await settle();
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[1].after, undefined);
  assert.equal(h.state(), successor);
  assert.equal(successor.actorId, "customer-b");
});

test("verification and continuation transport failures never publish private results", async t => {
  const h = harness(t, { verify: () => Promise.reject(new Error("unavailable")) });
  h.focus(true);
  await settle();
  h.tick(15000);
  h.view.more(h.state());
  await settle();
  assert.equal(h.calls.length, 1);
  assert.equal(h.state().kind, "unavailable");
  h.view.refresh();
  await settle();
  h.queue.push(Promise.reject(new Error("unavailable")));
  h.view.more(h.state());
  await settle();
  assert.equal(h.state().kind, "unavailable");
});

test("initial read rejects conflicting actor, target kind and invalid lifetime", async t => {
  const h = harness(t);
  const foreign = receipt([row(2)]);
  foreign.value.content.page.actorId = "customer-b";
  for (const invalid of [foreign, detail(), receipt([row(2)], undefined, actor, Infinity)]) {
    h.queue.push(invalid);
    h.focus(true);
    await settle();
    assert.equal(h.state().kind, "unavailable");
    h.focus(false);
  }
});

test("continuation cannot escape an invalid owner cursor", async t => {
  const h = harness(t);
  h.queue.push(receipt([], id(2)));
  h.focus(true);
  await settle();
  h.queue.push(receipt([row(1)]));
  h.view.more(h.state());
  await settle();
  assert.equal(h.state().kind, "unavailable");
});

test("explicit hide cancels the work and stopped view admits no further requests", async t => {
  const pending = deferred();
  const h = harness(t);
  h.queue.push(pending.promise);
  h.focus(true);
  await settle();
  h.view.hide();
  assert.equal(h.calls[0].signal.aborted, true);
  pending.resolve(receipt([row(2)]));
  await settle();
  assert.equal(h.state(), hiddenOrderView);
  h.view.stop();
  h.view.refresh();
  h.view.sync();
  h.view.stop();
  assert.equal(h.calls.length, 1);
});

test("a shortened session without pagination retires at the verified time", async t => {
  const h = harness(t, { verify: async () => session(actor, now + 17000) });
  h.focus(true);
  await settle();
  h.tick(15000);
  await settle();
  assert.equal(h.state().expiresAt, now + 17000);
  h.tick(2000);
  await settle();
  assert.equal(h.state().kind, "unavailable");
});


test("same-actor replacement browser families cannot extend or paginate the visible order receipt", async t => {
  const familyId = "12345678-1234-4234-8234-123456789abc";
  const successor = "12345678-1234-4234-8234-123456789abd";
  const bound = (rows, cursor, family) => {
    const value = receipt(rows, cursor);
    value.value.familyId = family;
    return value;
  };
  const h = harness(t, { verify: async (_signal, expected, family) => {
    assert.equal(expected, actor);
    assert.equal(family, familyId);
    return { ...session(), familyId: successor };
  } });
  h.queue.push(bound([row(2)], id(2), familyId));
  h.focus(true);
  await settle();
  assert.equal(h.state().familyId, familyId);
  h.tick(15000);
  await settle();
  assert.deepEqual(h.state(), { kind: "unavailable" });
  h.queue.push(bound([row(2)], id(2), familyId));
  h.view.refresh();
  await settle();
  h.queue.push(bound([row(1)], undefined, successor));
  h.view.more(h.state());
  await settle();
  assert.equal(h.calls.at(-1).familyId, familyId);
  assert.deepEqual(h.state(), { kind: "unavailable" });
});

test("Order detail routing admits only exact DSH identifiers before mounting private reads", () => {
  const orderId = id(1);
  for (const storeId of ["store-a", "-", "a".repeat(64)]) {
    assert.deepEqual(readOrderDetailTarget(orderId, storeId), { kind: "detail", storeId, orderId });
  }
  for (const invalid of [undefined, null, "", "ORDER-" + "a".repeat(32), "order-" + "A".repeat(32),
    "order-" + "a".repeat(31), "order-" + "a".repeat(33), orderId + "\n", "../private", [orderId], [orderId, id(2)], 1, true]) {
    assert.equal(readOrderDetailTarget(invalid, "store-a"), null);
  }
  for (const invalid of [undefined, null, "", "UPPER", "store/a", "a".repeat(65), "store-a\n", ["store-a"], ["store-a", "store-b"], 1, true]) {
    assert.equal(readOrderDetailTarget(orderId, invalid), null);
  }
});

test("noncanonical Identity expiry cannot retain private orders on revalidation", async t => {
  const h = harness(t, { verify: async () => ({ actorId: actor, sessionExpiresAt: "2026-12-04" }) });
  h.focus(true);
  await settle();
  const old = h.state();
  assert.equal(old.kind, "ready");
  h.tick(15000);
  await settle();
  assert.deepEqual(h.state(), { kind: "unavailable" });
  assert.equal(h.view.visible(old), hiddenOrderView);
});


test("expired order evidence cannot reappear or authorize navigation and pagination after clock rollback", async t => {
  let monotonic = 100;
  t.mock.method(performance, "now", () => monotonic);
  const h = harness(t);
  h.queue.push(receipt([row(2)], id(2), actor, now + 500));
  h.focus(true);
  await settle();
  const original = h.state();
  monotonic += 1000;
  t.mock.timers.setTime(now + 1000);
  assert.equal(h.view.visible(original), hiddenOrderView);
  t.mock.timers.setTime(now - 10000);
  assert.equal(h.view.visible(original), hiddenOrderView);
  assert.equal(h.view.canOpen(original, id(2), "store-a"), false);
  h.view.more(original);
  await settle();
  assert.equal(h.calls.length, 1);
});


test("order expiry conceals without automatic reread until explicit refresh", async t => {
  const h = harness(t);
  h.queue.push(receipt([row(2)], id(2), actor, now + 500));
  h.focus(true);
  await settle();
  const old = h.state();
  h.tick(500);
  await settle();
  assert.deepEqual(h.state(), { kind: "unavailable" });
  assert.equal(h.view.visible(old), hiddenOrderView);
  h.view.sync();
  h.tick(1000);
  await settle();
  assert.equal(h.calls.length, 1);
  h.queue.push(receipt([row(1)], undefined, actor, now + 60000));
  h.view.refresh();
  await settle();
  assert.equal(h.calls.length, 2);
  assert.deepEqual(h.state().content.page.orders, [row(1)]);
});


test("an abort observer reopening the view is not concealed by retired cleanup", async t => {
  const pending = deferred(), signals = [];
  const h = harness(t, { read: async (_target, signal) => {
    signals.push(signal);
    if (signals.length === 1) {
      signal.addEventListener("abort", () => h.view.refresh(), { once: true });
      return pending.promise;
    }
    return receipt([row(3)], undefined, "customer-b");
  } });
  h.focus(true);
  h.view.hide();
  await settle();
  const successor = h.state();
  assert.equal(signals.length, 2);
  assert.equal(signals[0].aborted, true);
  assert.equal(signals[1].aborted, false);
  assert.equal(successor.kind, "ready");
  assert.equal(successor.actorId, "customer-b");
  pending.resolve(receipt([row(2)]));
  await settle();
  assert.equal(h.state(), successor);
});

test("retirement during initial loading publication prevents any obsolete dispatch", async t => {
  const h = harness(t);
  h.observe(next => {
    if (next.kind === "loading") {
      h.observe(undefined);
      h.view.hide();
      h.view.sync();
    }
  });
  h.focus(true);
  await settle();
  assert.equal(h.calls.length, 1);
  assert.equal(h.state().kind, "ready");
  assert.equal(h.calls[0].signal.aborted, false);
});

test("an expiry cleanup abort observer can establish a fresh successor without old expiry overwriting it", async t => {
  const pending = deferred(), signals = [];
  const h = harness(t, { read: async (_target, signal) => {
    signals.push(signal);
    if (signals.length === 1) return receipt([row(2)], id(2), actor, now + 500);
    if (signals.length === 2) {
      signal.addEventListener("abort", () => h.view.refresh(), { once: true });
      return pending.promise;
    }
    return receipt([row(3)], undefined, "customer-b", now + 60000);
  } });
  h.focus(true);
  await settle();
  h.view.more(h.state());
  h.tick(500);
  await settle();
  assert.equal(signals.length, 3);
  assert.equal(signals[1].aborted, true);
  assert.equal(signals[2].aborted, false);
  assert.equal(h.state().kind, "ready");
  assert.equal(h.state().actorId, "customer-b");
  const successor = h.state();
  pending.resolve(receipt([row(1)]));
  await settle();
  assert.equal(h.state(), successor);
});

test("a settled verification cannot resume an obsolete queued page after a publication observer refreshes", async t => {
  const pending = deferred();
  const h = harness(t, { verify: () => pending.promise });
  h.focus(true);
  await settle();
  h.tick(15000);
  h.view.more(h.state());
  h.queue.push(receipt([row(4)], undefined, "customer-b"));
  h.observe(next => {
    if (next.kind === "ready" && !next.busy) {
      h.observe(undefined);
      h.view.refresh();
    }
  });
  pending.resolve(session());
  await settle();
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[1].after, undefined);
  assert.equal(h.state().actorId, "customer-b");
});
