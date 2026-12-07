import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { DshPublicError } from "@bthwani/dsh";
import { createMerchantOrders } from "./merchant-orders.ts";

const id = "order-" + "a".repeat(32);
const other = "order-" + "b".repeat(32);
const firstTarget = { kind: "list" };
const secondTarget = { kind: "list", after: { orderId: id, storeId: "store-a", confirmedAt: "2026-12-03T00:00:00Z" }, previous: firstTarget };
function fixture() {
  const session = { actorId: "actor-a", role: "merchant", sessionExpiresAt: new Date(Date.now() + 120000).toISOString() };
  const admitted = { foreground: true, enabled: true, busy: false, visit: {}, session,
    standing: { session, value: { actorId: session.actorId, stores: [{ id: "store-a" }] } } };
  let state = { ...admitted, foreground: false };
  const listeners = new Set();
  const source = { getSnapshot: () => state, subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); } };
  const calls = [];
  const owner = createMerchantOrders("actor-a", "store-a", (target, signal, receipt) =>
    new Promise((resolve, reject) => calls.push({ target, signal, receipt, resolve: (value, expiresAt = Date.parse(receipt.sessionExpiresAt)) => resolve({ value, expiresAt }), reject })));
  const close = owner.bindWorkspace(source);
  return { owner, calls, admitted, close, listeners, source, silent(next) { state = next; }, publish(next) { state = next; for (const notify of [...listeners]) notify(); } };
}
const page = (orders = [id], cursor = id) => ({ kind: "list", page: {
  actorId: "actor-a", storeId: "store-a", orders: orders.map(orderId => ({ orderId, storeId: "store-a", confirmedAt: orderId === other ? "2026-12-02T23:59:59Z" : "2026-12-03T00:00:00Z" })),
  ...(cursor ? { nextCursor: cursor } : {}),
} });
const detail = (orderId = id) => ({ kind: "detail", preparation: {
  orderId, storeId: "store-a", fulfillmentMode: "CUSTOMER_PICKUP", stage: "CREATED", version: 1,
} });
const settle = async () => { await Promise.resolve(); await Promise.resolve(); };

test("exact lookup reads orders outside the current page and returns to the same directory position", async t => {
  const f = fixture(); t.after(f.close);
  const { owner, calls, admitted } = f;
  f.publish(admitted);
  calls[0].resolve(page()); await settle();
  const first = owner.getSnapshot();
  owner.next(first);
  calls[1].resolve(page([], null)); await settle();
  const second = owner.getSnapshot();
  owner.lookup(first, other);
  owner.lookup(second, `${other}x`);
  owner.open(second, other);
  assert.equal(calls.length, 2);
  owner.lookup(second, other);
  owner.lookup(second, id);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2].target, { kind: "detail", orderId: other, returnTo: secondTarget });
  calls[2].resolve(detail(other)); await settle();
  assert.equal(owner.getSnapshot().content.preparation.orderId, other);
  owner.back(owner.getSnapshot());
  assert.deepEqual(calls[3].target, secondTarget);
});

test("lookup distinguishes the owner's scoped miss from outage and conceals revoked results", async t => {
  const f = fixture(); t.after(f.close);
  const { owner, calls, admitted } = f;
  f.publish(admitted);
  calls[0].resolve(page()); await settle();
  owner.lookup(owner.getSnapshot(), other);
  calls[1].reject(new DshPublicError(404, "NOT_FOUND", Date.parse(f.admitted.session.sessionExpiresAt))); await settle();
  assert.deepEqual(owner.getSnapshot(), { kind: "unavailable", target: { kind: "detail", orderId: other, returnTo: firstTarget }, notFound: true });
  owner.back(owner.getSnapshot());
  calls[2].resolve(page()); await settle();
  owner.lookup(owner.getSnapshot(), other);
  calls[3].reject(new DshPublicError(503, "OWNER_UNAVAILABLE")); await settle();
  assert.equal(owner.getSnapshot().kind, "unavailable");
  assert.equal(owner.getSnapshot().notFound, undefined);
  owner.refresh();
  assert.deepEqual(calls[4].target, { kind: "detail", orderId: other, returnTo: firstTarget });
  f.publish({ ...admitted, foreground: false });
  assert.equal(calls[4].signal.aborted, true);
  calls[4].reject(new DshPublicError(404, "NOT_FOUND", Date.parse(f.admitted.session.sessionExpiresAt))); await settle();
  assert.deepEqual(owner.getSnapshot(), { kind: "hidden" });
});

test("selected Store owner reads, pagination, detail and return use only verified current results", async t => {
  const f = fixture(); t.after(f.close);
  const { owner, calls, admitted } = f;
  const observed = [];
  const off = owner.subscribe(() => observed.push(owner.getSnapshot().kind)); t.after(off);
  assert.equal(owner.getServerSnapshot().kind, "hidden");
  owner.refresh();
  assert.equal(calls.length, 0);
  f.publish(admitted);
  assert.deepEqual(calls[0].target, { kind: "list" });
  assert.equal(owner.getSnapshot().kind, "loading");
  calls[0].resolve(page()); await settle();
  const first = owner.getSnapshot();
  assert.equal(first.kind, "ready");
  owner.open(first, other);
  assert.equal(calls.length, 1);
  owner.next(first);
  assert.deepEqual(calls[1].target, secondTarget);
  owner.open(first, id);
  assert.equal(calls.length, 2);
  calls[1].resolve(page([other], null)); await settle();
  const second = owner.getSnapshot();
  owner.next(second); assert.equal(calls.length, 2);
  owner.open(second, other);
  assert.deepEqual(calls[2].target, { kind: "detail", orderId: other, returnTo: secondTarget });
  calls[2].resolve(detail(other)); await settle();
  const selected = owner.getSnapshot();
  assert.equal(selected.content.preparation.orderId, other);
  owner.back(selected);
  assert.deepEqual(calls[3].target, secondTarget);
  calls[3].resolve(page([], null)); await settle();
  assert.equal(owner.getSnapshot().content.page.orders.length, 0);
  assert.ok(observed.includes("loading"));
  assert.ok(observed.includes("ready"));
});

test("revocation, visit replacement, foreground loss and disposal retire late reads", async t => {
  const f = fixture(); t.after(f.close);
  const { owner, calls, admitted } = f;
  f.publish(admitted);
  f.publish({ ...admitted, foreground: false });
  assert.equal(calls[0].signal.aborted, true);
  calls[0].resolve(page()); await settle();
  assert.equal(owner.getSnapshot().kind, "hidden");
  f.publish({ ...admitted, visit: {} });
  assert.equal(calls.length, 2);
  f.publish({ ...admitted, standing: { ...admitted.standing, value: { actorId: "actor-a", stores: [] } } });
  assert.equal(calls[1].signal.aborted, true);
  calls[1].resolve(page()); await settle();
  assert.equal(owner.getSnapshot().kind, "hidden");
  f.publish(admitted);
  assert.equal(calls.length, 3);
  f.close();
  assert.equal(calls[2].signal.aborted, true);
  assert.equal(f.listeners.size, 0);
  calls[2].resolve(page()); await settle();
  assert.equal(owner.getSnapshot().kind, "hidden");
});

test("wrong actor, store, row and detail are refused; network failure is not an empty directory", async t => {
  const f = fixture(); t.after(f.close);
  const { owner, calls, admitted } = f;
  f.publish(admitted);
  for (const [index, invalid] of [
    { kind: "list", page: { ...page().page, actorId: "actor-b" } },
    { kind: "list", page: { ...page().page, storeId: "store-b" } },
    { kind: "list", page: { ...page().page, orders: [{ ...page().page.orders[0], storeId: "store-b" }] } },
    detail(),
  ].entries()) {
    calls[index].resolve(invalid); await settle();
    assert.equal(owner.getSnapshot().kind, "unavailable");
    owner.refresh();
  }
  calls[4].reject(new Error("404")); await settle();
  assert.equal(owner.getSnapshot().kind, "unavailable");
  owner.refresh();
  calls[5].resolve(page()); await settle();
  owner.open(owner.getSnapshot(), id);
  calls[6].resolve(detail(other)); await settle();
  assert.equal(owner.getSnapshot().kind, "unavailable");
  owner.back(owner.getSnapshot());
  calls[7].resolve(page()); await settle();
  owner.open(owner.getSnapshot(), id);
  calls[8].resolve({ kind: "detail", preparation: { ...detail().preparation, storeId: "store-b" } }); await settle();
  assert.equal(owner.getSnapshot().kind, "unavailable");
});

test("retry preserves the failed page or detail and recovery can return to that page", async t => {
  const f = fixture(); t.after(f.close);
  const { owner, calls, admitted } = f;
  f.publish(admitted);
  calls[0].resolve(page()); await settle();
  owner.next(owner.getSnapshot());
  calls[1].reject(new Error("unavailable")); await settle();
  owner.refresh();
  assert.deepEqual(calls[2].target, secondTarget);
  calls[2].resolve(page([other], null)); await settle();
  owner.open(owner.getSnapshot(), other);
  calls[3].reject(new Error("unavailable")); await settle();
  owner.refresh();
  assert.deepEqual(calls[4].target, { kind: "detail", orderId: other, returnTo: secondTarget });
  calls[4].reject(new Error("unavailable")); await settle();
  owner.back(owner.getSnapshot());
  assert.deepEqual(calls[5].target, secondTarget);
});

test("previous page rechecks the owner from a current verified or failed page", async t => {
  const f = fixture(); t.after(f.close);
  const { owner, calls } = f;
  f.publish(f.admitted);
  calls[0].resolve(page()); await settle();
  const first = owner.getSnapshot();
  owner.previous(first);
  assert.equal(calls.length, 1);
  owner.next(first);
  calls[1].resolve(page([other], null)); await settle();
  const second = owner.getSnapshot();
  owner.previous(second);
  owner.previous(second);
  assert.deepEqual(calls[2].target, firstTarget);
  assert.equal(calls.length, 3);
  assert.equal(owner.getSnapshot().kind, "loading");
  calls[2].resolve(page()); await settle();
  owner.next(owner.getSnapshot());
  calls[3].reject(new Error("owner unavailable")); await settle();
  const failedPage = owner.getSnapshot();
  owner.previous(failedPage);
  assert.deepEqual(calls[4].target, firstTarget);
  f.publish({ ...f.admitted, foreground: false });
  assert.equal(calls[4].signal.aborted, true);
  calls[4].resolve(page()); await settle();
  owner.previous(failedPage);
  assert.equal(calls.length, 5);
  assert.equal(owner.getSnapshot().kind, "hidden");
});

test("request timeout hides noncooperative results and permits a fresh owner read", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const f = fixture(); t.after(f.close);
  const { owner, calls, admitted } = f;
  f.publish(admitted);
  t.mock.timers.tick(20000);
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(owner.getSnapshot().kind, "unavailable");
  owner.refresh();
  calls[0].resolve(page()); await settle();
  assert.equal(owner.getSnapshot().kind, "loading");
  calls[1].resolve(page([], null)); await settle();
  assert.equal(owner.getSnapshot().kind, "ready");
  t.mock.timers.tick(100001);
  assert.equal(owner.getSnapshot().kind, "hidden");
});
test("shortened session expiry immediately bounds previously verified data", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const f = fixture(); t.after(f.close);
  f.publish(f.admitted);
  f.calls[0].resolve(page()); await settle();
  const session = { ...f.admitted.session, sessionExpiresAt: new Date(Date.now() + 1000).toISOString() };
  f.publish({ ...f.admitted, session, standing: { ...f.admitted.standing, session } });
  assert.equal(f.owner.getSnapshot().kind, "ready");
  t.mock.timers.tick(1001);
  assert.equal(f.owner.getSnapshot().kind, "hidden");
  f.owner.next(f.owner.getSnapshot());
  f.owner.back(f.owner.getSnapshot());
  assert.equal(f.calls.length, 1);
});

test("old Store view cannot open a detail after a replacement visit", async t => {
  const f = fixture(); t.after(f.close);
  f.publish(f.admitted);
  f.calls[0].resolve(page()); await settle();
  const old = f.owner.getSnapshot();
  f.publish({ ...f.admitted, visit: {} });
  f.owner.open(old, id);
  f.owner.back(old);
  assert.equal(f.calls.length, 2);
  f.calls[1].resolve(page([], null)); await settle();
  assert.equal(f.owner.getSnapshot().content.page.orders.length, 0);
});
test("subscription failure, rebind and obsolete cleanup fail closed", async t => {
  const f = fixture(); t.after(f.close);
  assert.throws(() => f.owner.bindWorkspace(f.source), /ALREADY_BOUND/);
  f.close();
  assert.throws(() => f.owner.bindWorkspace({ ...f.source, subscribe() { throw new Error("subscribe"); } }), /subscribe/);
  const close = f.owner.bindWorkspace(f.source); t.after(close);
  f.publish(f.admitted);
  f.close();
  assert.equal(f.listeners.size, 1);
  f.calls[0].resolve(page()); await settle();
  assert.equal(f.owner.getSnapshot().kind, "ready");
  f.owner.back(f.owner.getSnapshot());
  f.owner.open(f.owner.getSnapshot(), id);
  assert.deepEqual(f.calls[1].target, { kind: "detail", orderId: id, returnTo: firstTarget });
  f.calls[1].resolve(detail()); await settle();
  f.owner.next(f.owner.getSnapshot());
  f.owner.open(f.owner.getSnapshot(), id);
  f.owner.back(f.owner.getSnapshot());
  assert.deepEqual(f.calls[2].target, { kind: "list" });
});

test("a reentrant abort cannot supersede the replacement visit", async t => {
  const f = fixture(); t.after(f.close);
  f.publish(f.admitted);
  f.calls[0].signal.addEventListener("abort", () => f.publish({ ...f.admitted, visit: {} }));
  f.owner.refresh();
  assert.equal(f.calls.length, 2);
  f.calls[0].resolve(page()); await settle();
  assert.equal(f.owner.getSnapshot().kind, "loading");
  f.calls[1].resolve(page([], null)); await settle();
  assert.equal(f.owner.getSnapshot().content.page.orders.length, 0);
});

test("pending response after monotonic deadline is never published", async t => {
  const f = fixture(); t.after(f.close);
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  f.publish(f.admitted);
  clock = 20001;
  f.calls[0].resolve(page()); await settle();
  assert.equal(f.owner.getSnapshot().kind, "unavailable");
});
test("foreign admission and busy workspace never issue Store reads", async t => {
  const f = fixture(); t.after(f.close);
  const foreign = { ...f.admitted.session, actorId: "actor-b" };
  f.publish({ ...f.admitted, session: foreign, standing: { session: foreign, value: { actorId: "actor-b", stores: [{ id: "store-a" }] } } });
  f.owner.refresh();
  assert.equal(f.calls.length, 0);
  f.publish({ ...f.admitted, busy: true });
  assert.equal(f.owner.getSnapshot().kind, "hidden");
  f.publish(f.admitted);
  f.calls[0].resolve(page()); await settle();
  f.owner.open(f.owner.getSnapshot(), id);
  f.calls[1].resolve(page()); await settle();
  assert.equal(f.owner.getSnapshot().kind, "unavailable");
});

test("withdrawal during loading notification prevents owner dispatch", t => {
  const f = fixture(); t.after(f.close);
  const off = f.owner.subscribe(() => {
    if (f.owner.getSnapshot().kind === "loading") f.publish({ ...f.admitted, foreground: false });
  });
  t.after(off);
  f.publish(f.admitted);
  assert.equal(f.calls.length, 0);
  assert.equal(f.owner.getSnapshot().kind, "hidden");
});
test("scope is checked before notifications and on completion of pending work", async t => {
  const f = fixture(); t.after(f.close);
  f.publish(f.admitted);
  f.silent({ ...f.admitted, foreground: false });
  f.calls[0].resolve(page()); await settle();
  assert.equal(f.owner.getSnapshot().kind, "hidden");
  f.publish({ ...f.admitted, foreground: false });
  f.publish(f.admitted);
  f.calls[1].resolve(page()); await settle();
  const old = f.owner.getSnapshot();
  f.silent({ ...f.admitted, standing: null });
  f.owner.next(old);
  f.owner.refresh();
  assert.equal(f.owner.getSnapshot().kind, "hidden");
  assert.equal(f.calls.length, 2);
});

test("reentrant refresh on hidden publication starts only one directory read", t => {
  const f = fixture(); t.after(f.close);
  let fired = false;
  const off = f.owner.subscribe(() => {
    if (!fired && f.owner.getSnapshot().kind === "hidden") {
      fired = true;
      f.owner.refresh();
    }
  });
  t.after(off);
  f.publish(f.admitted);
  assert.equal(f.calls.length, 1);
});
test("abort callbacks during completion, failure and timeout cannot overwrite a new visit", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  for (const outcome of ["success", "error", "timeout"]) {
    const f = fixture();
    try {
      f.publish(f.admitted);
      f.calls[0].signal.addEventListener("abort", () => f.publish({ ...f.admitted, visit: {} }));
      if (outcome === "success") f.calls[0].resolve(page());
      else if (outcome === "error") f.calls[0].reject(new Error("network"));
      else t.mock.timers.tick(20000);
      await settle();
      assert.equal(f.calls.length, 2);
      assert.equal(f.owner.getSnapshot().kind, "loading");
      f.calls[1].resolve(page([], null)); await settle();
      assert.equal(f.owner.getSnapshot().content.page.orders.length, 0);
    } finally { f.close(); }
  }
});
test("new admission during old visit revocation owns the replacement read", async t => {
  const f = fixture(); t.after(f.close);
  f.publish(f.admitted);
  f.calls[0].signal.addEventListener("abort", () => f.publish({ ...f.admitted, visit: {} }));
  f.publish({ ...f.admitted, foreground: false });
  assert.equal(f.calls.length, 2);
  assert.equal(f.owner.getSnapshot().kind, "loading");
  f.calls[1].resolve(page()); await settle();
  assert.equal(f.owner.getSnapshot().kind, "ready");
});

test("old order evidence cannot resurrect after the initiating session expires and the clock rolls back", async t => {
  const start = Date.parse("2026-12-01T00:00:00Z");
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
  let mono = 0;
  t.mock.method(performance, "now", () => mono);
  const f = fixture(); t.after(f.close);
  f.publish(f.admitted);
  f.calls[0].resolve(page()); await settle();
  const old = f.owner.getSnapshot();
  assert.equal(old.kind, "ready");
  mono = 120001;
  t.mock.timers.setTime(start - 10000);
  assert.equal(f.owner.getSnapshot().kind, "hidden");
  f.owner.open(old, id);
  assert.equal(f.calls.length, 1);
});

test("a replacement session family within the same route cannot reuse an earlier order projection",async t=>{
  const f=fixture();t.after(f.close);
  f.publish(f.admitted);
  f.calls[0].resolve(page());await settle();
  const old=f.owner.getSnapshot();
  const session={...f.admitted.session,familyId:"22222222-2222-4222-a222-222222222222"};
  const replacement={...f.admitted,session,standing:{...f.admitted.standing,session}};
  f.silent(replacement);
  assert.equal(f.owner.getSnapshot().kind,"hidden");
  f.owner.open(old,id);
  assert.equal(f.calls.length,1);
  f.publish(replacement);
  assert.equal(f.calls.length,2);
  f.calls[1].resolve(page([],null));await settle();
  assert.equal(f.owner.getSnapshot().content.page.orders.length,0);
});

test("each Order read receives its initiating admitted receipt, not a renewed replacement", async t => {
  const f = fixture(); t.after(f.close);
  f.publish(f.admitted);
  assert.equal(f.calls[0].receipt, f.admitted.session);
  const session = { ...f.admitted.session, sessionExpiresAt: new Date(Date.now() + 240000).toISOString() };
  f.publish({ ...f.admitted, session, standing: { ...f.admitted.standing, session } });
  assert.equal(f.calls[0].receipt, f.admitted.session);
  f.calls[0].resolve(page()); await settle();
  f.owner.open(f.owner.getSnapshot(), id);
  assert.equal(f.calls[1].receipt, session);
});

test("orders own their platform availability and renderer does not implement owner transport", () => {
  const source = path => readFileSync(new URL(path, import.meta.url), "utf8");
  const screen = source("./merchant-orders-screen.tsx");
  const navigation = source("../navigation/merchant-workspace.tsx");
  assert.doesNotMatch(screen, /withNativeMerchantSession|listCurrentMerchantStoreOrders|readOrderPreparation/);
  assert.match(screen, /Platform\.OS === "web"/);
  assert.match(screen, /merchantOrderReader\(actorId, storeId\)/);
  assert.doesNotMatch(navigation, /section === "orders" && !web|merchant-section-unavailable/);
  const transport = source("./merchant-orders-transport.ts");
  assert.match(transport, /merchantSessionRemaining\(session\)/);
  assert.match(transport, /withNativeMerchantSession/);
});

test("orders reject a corrupt initial elapsed window before DSH dispatch", async t => {
  t.mock.method(performance, "now", () => -100);
  const f = fixture(); t.after(f.close);
  f.publish(f.admitted);
  await settle();
  assert.equal(f.calls.length, 0);
  assert.notEqual(f.owner.getSnapshot().kind, "ready");
});

test("order settlement rechecks original elapsed lifetime after transport retirement", async t => {
  for (const invalidation of ["elapsed", "rollback", "nonfinite"]) {
    for (const outcome of ["page", "detail", "miss"]) {
      await t.test(invalidation + ":" + outcome, async t => {
        let mono = 100;
        t.mock.method(performance, "now", () => mono);
        const f = fixture(); t.after(f.close);
        f.publish(f.admitted);
        if (outcome !== "page") {
          f.calls[0].resolve(page()); await settle();
          f.owner.lookup(f.owner.getSnapshot(), other);
        }
        const call = f.calls.at(-1);
        call.signal.addEventListener("abort", () => {
          mono = invalidation === "elapsed" ? 20100 : invalidation === "rollback" ? 99 : NaN;
        });
        if (outcome === "miss") call.reject(new DshPublicError(404, "NOT_FOUND", Date.parse(f.admitted.session.sessionExpiresAt)));
        else call.resolve(outcome === "page" ? page() : detail(other));
        await settle();
        const result = f.owner.getSnapshot();
        assert.notEqual(result.kind, "ready");
        assert.equal(result.notFound, undefined);
        assert.equal(call.signal.aborted, true);
      });
    }
  }
});


test("order projection cannot outlive a shorter native receipt", async t => {
  let mono = 100;
  t.mock.method(performance, "now", () => mono);
  const f = fixture(); t.after(f.close);
  f.publish(f.admitted);
  f.calls[0].resolve(page(), Date.now() + 1000);
  await settle();
  assert.equal(f.owner.getSnapshot().kind, "ready");
  mono += 1001;
  assert.equal(f.owner.getSnapshot().kind, "hidden");
});


test("order receipt and scoped absence survive neither shortening nor a changed visit during retirement", async t => {
  for (const kind of ["shorter-receipt", "shorter-session", "withdrawn", "replacement", "absence-expired"]) {
    await t.test(kind, async t => {
      let mono = 100;
      const start = Date.parse("2026-12-01T00:00:00Z");
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
      t.mock.method(performance, "now", () => mono);
      const f = fixture(); t.after(f.close);
      f.publish(f.admitted);
      if (kind === "absence-expired") {
        f.calls[0].resolve(page()); await settle();
        f.owner.lookup(f.owner.getSnapshot(), other);
        f.calls[1].reject(new DshPublicError(404, "NOT_FOUND", Date.parse(f.admitted.session.sessionExpiresAt))); await settle();
        assert.equal(f.owner.getSnapshot().notFound, true);
        const session = { ...f.admitted.session, sessionExpiresAt: new Date(start + 1000).toISOString() };
        f.publish({ ...f.admitted, session, standing: { ...f.admitted.standing, session } });
        mono += 1001;
        assert.equal(f.owner.getSnapshot().kind, "hidden");
        return;
      }
      f.calls[0].signal.addEventListener("abort", () => {
        if (kind === "shorter-receipt") mono += 1001;
        else if (kind === "shorter-session") {
          const session = { ...f.admitted.session, sessionExpiresAt: new Date(start + 1000).toISOString() };
          f.publish({ ...f.admitted, session, standing: { ...f.admitted.standing, session } });
          mono += 1001;
        } else if (kind === "withdrawn") f.publish({ ...f.admitted, foreground: false });
        else f.publish({ ...f.admitted, visit: {} });
      });
      f.calls[0].resolve(page(), kind === "shorter-receipt" ? start + 1000 : start + 120000);
      await settle();
      assert.notEqual(f.owner.getSnapshot().kind, "ready");
      if (kind === "replacement") {
        assert.equal(f.calls.length, 2);
        f.calls[1].resolve(page([], null)); await settle();
        assert.equal(f.owner.getSnapshot().content.page.orders.length, 0);
      }
    });
  }
});


test("only a settled scoped miss can survive, and only for its original shorter receipt", async t => {
  for (const bound of ["unsettled", "short", "expired", "invalid"]) {
    await t.test(bound, async t => {
      let mono = 100;
      const start = Date.parse("2026-12-07T00:00:00Z");
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
      t.mock.method(performance, "now", () => mono);
      const f = fixture(); t.after(f.close);
      f.publish(f.admitted);
      f.calls[0].resolve(page()); await settle();
      f.owner.lookup(f.owner.getSnapshot(), other);
      f.calls[1].reject(new DshPublicError(404, "NOT_FOUND", bound === "unsettled" ? undefined : bound === "short" ? start + 1000 : bound === "expired" ? start : NaN));
      await settle();
      if (bound === "short") {
        assert.equal(f.owner.getSnapshot().notFound, true);
        mono += 1001;
        assert.equal(f.owner.getSnapshot().kind, "hidden");
      } else assert.equal(f.owner.getSnapshot().notFound, undefined);
    });
  }
});

test("Merchant continuation refuses an owner page crossing its exact prior confirmation boundary and can retry", async t => {
  const f = fixture(); t.after(f.close);
  f.publish(f.admitted);
  f.calls[0].resolve(page()); await settle();
  f.owner.next(f.owner.getSnapshot());
  const crossing = page([other], null);
  crossing.page.orders[0].confirmedAt = "2026-12-03T00:00:00Z";
  f.calls[1].resolve(crossing); await settle();
  assert.equal(f.owner.getSnapshot().kind, "unavailable");
  f.owner.refresh();
  const duplicate = page([id], null);
  duplicate.page.orders[0].confirmedAt = "2026-12-02T23:59:59Z";
  f.calls[2].resolve(duplicate); await settle();
  assert.equal(f.owner.getSnapshot().kind, "unavailable");
  f.owner.refresh();
  f.calls[3].resolve(page([other], null)); await settle();
  assert.equal(f.owner.getSnapshot().kind, "ready");
  assert.equal(f.owner.getSnapshot().content.page.orders[0].orderId, other);
});
