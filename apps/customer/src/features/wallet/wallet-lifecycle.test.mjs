import assert from "node:assert/strict";
import test from "node:test";
import { createWalletLifecycle, emptyWalletView } from "./wallet-lifecycle.ts";

const now = Date.parse("2026-11-29T00:00:00Z");
const actor = "fixture-customer-a";
const exact = "9007199254740993";
const denied = kind => ({ kind });
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const settle = () => new Promise(resolve => setImmediate(resolve));
const balance = (actorId = actor, expiresAt = now + 120000) => ({
  kind: "ready", balance: { actorId, currency: "YER", balanceYer: exact, availableYer: exact }, expiresAt,
});
const history = (ids, nextCursor = null, actorId = actor, expiresAt = now + 120000) => ({
  kind: "ready", history: {
    actorId, currency: "YER", hasMore: nextCursor !== null, nextCursor,
    items: ids.map(fundingId => ({ fundingId, amountYer: exact, postedAt: "2026-11-28T00:00:00Z" })),
  }, expiresAt,
});
function harness(t, balances = [balance()], histories = [history(["funding-0001"], "next")]) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now });
  let active = true;
  const views = [], balanceCalls = [], historyCalls = [];
  function take(queue) {
    assert.ok(queue.length, "unexpected owner read");
    const value = queue.shift();
    return value instanceof Error ? Promise.reject(value) : Promise.resolve(value);
  }
  const controller = createWalletLifecycle({
    active: () => active,
    readBalance(signal, expectedActor) {
      balanceCalls.push({ signal, expectedActor });
      return take(balances);
    },
    readHistory(signal, cursor, expectedActor) {
      historyCalls.push({ signal, cursor, expectedActor });
      return take(histories);
    },
  }, view => views.push(view));
  t.after(() => controller.stop());
  return {
    controller, balances, histories, balanceCalls, historyCalls,
    view: () => views.at(-1),
    setActive(value) { active = value; },
    async refresh() { controller.refresh(); await settle(); },
    async more() { controller.loadMore(); await settle(); },
    tick(ms) { t.mock.timers.tick(ms); },
  };
}
test("exact owner values and actor-bound continuation", async t => {
  const h = harness(t);
  h.histories.push(history(["funding-0002"], null, actor, now + 90000));
  await h.refresh();
  assert.equal(h.view().balance.balance.balanceYer, exact);
  assert.equal(h.historyCalls[0].expectedActor, actor);
  await h.more();
  assert.equal(h.historyCalls[1].cursor, "next");
  assert.equal(h.historyCalls[1].expectedActor, actor);
  assert.deepEqual(h.view().history.history.items.map(item => item.fundingId), ["funding-0001", "funding-0002"]);
  assert.equal(h.view().history.expiresAt, now + 90000);
  await h.more();
  assert.equal(h.historyCalls.length, 2);
});
test("stalled page releases its lease, permits retry and rejects late completion", async t => {
  const stalled = deferred();
  const h = harness(t);
  h.histories.push(stalled.promise, history(["funding-0003"]));
  await h.refresh();
  await h.more();
  assert.equal(h.view().loadingMore, true);
  h.controller.loadMore();
  assert.equal(h.historyCalls.length, 2);
  h.tick(12000);
  assert.equal(h.historyCalls[1].signal.aborted, true);
  assert.equal(h.view().moreError, true);
  assert.equal(h.view().loadingMore, false);
  assert.equal(h.view().balance.balance.balanceYer, exact);
  await h.more();
  assert.equal(h.historyCalls[2].cursor, "next");
  assert.deepEqual(h.view().history.history.items.map(item => item.fundingId), ["funding-0001", "funding-0003"]);
  stalled.resolve(history(["funding-late"]));
  await settle();
  assert.deepEqual(h.view().history.history.items.map(item => item.fundingId), ["funding-0001", "funding-0003"]);
});
test("stalled continuation permits the next foreground poll", async t => {
  const stalled = deferred();
  const h = harness(t, [balance(), balance(actor, now + 180000)],
    [history(["funding-0001"], "next"), stalled.promise, history(["funding-fresh"], null, actor, now + 180000)]);
  await h.refresh();
  await h.more();
  h.tick(12000);
  await settle();
  h.tick(18000);
  await settle();
  assert.equal(h.balanceCalls.length, 2);
  assert.equal(h.balanceCalls[1].expectedActor, actor);
  assert.equal(h.view().history.history.items[0].fundingId, "funding-fresh");
  stalled.reject(new Error("late fixture rejection"));
  await settle();
  assert.equal(h.view().history.history.items[0].fundingId, "funding-fresh");
});
test("duplicate items and repeated cursors retain the confirmed retry cursor", async t => {
  const h = harness(t);
  h.histories.push(history(["funding-0001"]), history(["funding-0002"], "next"), history(["funding-0003"]));
  await h.refresh();
  await h.more();
  assert.equal(h.view().moreError, true);
  assert.equal(h.view().history.history.nextCursor, "next");
  await h.more();
  assert.equal(h.view().moreError, true);
  assert.equal(h.view().history.history.items.length, 1);
  await h.more();
  assert.equal(h.view().moreError, false);
  assert.deepEqual(h.historyCalls.slice(1).map(call => call.cursor), ["next", "next", "next"]);
  assert.equal(h.view().history.history.items.length, 2);
});
test("page errors distinguish temporary unavailability from revoked access", async t => {
  const h = harness(t);
  h.histories.push(denied("unavailable"), new Error("fixture transport"), denied("signed-out"));
  await h.refresh();
  await h.more();
  assert.equal(h.view().moreError, true);
  assert.equal(h.view().balance.kind, "ready");
  await h.more();
  assert.equal(h.view().moreError, true);
  await h.more();
  assert.deepEqual(h.view(), { ...emptyWalletView, balance: denied("signed-out") });
});
for (const [name, page] of [
  ["different actor", history(["funding-0002"], null, "fixture-customer-b")],
  ["expired proof", history(["funding-0002"], null, actor, now)],
]) {
  test("continuation conceals private data on " + name, async t => {
    const h = harness(t);
    h.histories.push(page);
    await h.refresh();
    await h.more();
    assert.deepEqual(h.view(), { ...emptyWalletView, balance: denied("signed-out") });
  });
}
test("initial reads reject unavailable, denied, expired and cross-account evidence", async t => {
  const h = harness(t, [
    denied("unavailable"), denied("signed-out"), balance(actor, now), balance(), balance(),
  ], [history(["funding-0001"], null, "fixture-customer-b"), denied("unavailable")]);
  for (const expected of ["unavailable", "signed-out", "signed-out", "signed-out", "unavailable"]) {
    await h.refresh();
    assert.deepEqual(h.view(), { ...emptyWalletView, balance: denied(expected) });
  }
});
test("poll retains valid same-actor evidence only until both new reads settle", async t => {
  const pending = deferred();
  const h = harness(t, [balance(), balance(actor, now + 180000)], [history(["funding-0001"]), pending.promise]);
  await h.refresh();
  h.tick(30000);
  await settle();
  assert.equal(h.view().history.history.items[0].fundingId, "funding-0001");
  pending.resolve(history(["funding-0002"], null, actor, now + 180000));
  await settle();
  assert.equal(h.view().history.history.items[0].fundingId, "funding-0002");
  assert.equal(h.view().history.expiresAt, now + 180000);
});
test("foreground deadline clears data, rejects late balance and permits refresh", async t => {
  const pending = deferred();
  const h = harness(t, [balance(), pending.promise, balance()], [history(["funding-0001"]), history(["funding-0002"])]);
  await h.refresh();
  h.tick(30000);
  await settle();
  h.tick(12000);
  await settle();
  assert.equal(h.balanceCalls[1].signal.aborted, true);
  assert.deepEqual(h.view(), { ...emptyWalletView, balance: denied("unavailable") });
  pending.resolve(balance());
  await settle();
  assert.equal(h.view().balance.kind, "unavailable");
  await h.refresh();
  assert.equal(h.view().history.history.items[0].fundingId, "funding-0002");
});
test("expiry conceals both balance and history", async t => {
  const h = harness(t, [balance(actor, now + 15000)], [history(["funding-0001"], null, actor, now + 10000)]);
  await h.refresh();
  h.tick(10000);
  assert.deepEqual(h.view(), { ...emptyWalletView, balance: denied("signed-out") });
});
test("background and stop cancel owned work and discard late data", async t => {
  const pending = deferred();
  const h = harness(t, [balance(), balance()], [history(["funding-0001"], "next"), pending.promise, history(["funding-0002"])]);
  await h.refresh();
  await h.more();
  h.setActive(false);
  h.controller.hide();
  assert.equal(h.historyCalls[1].signal.aborted, true);
  assert.deepEqual(h.view(), emptyWalletView);
  pending.resolve(history(["funding-late"]));
  await settle();
  assert.deepEqual(h.view(), emptyWalletView);
  await h.refresh();
  assert.equal(h.balanceCalls.length, 1);
  h.setActive(true);
  await h.refresh();
  assert.equal(h.view().history.history.items[0].fundingId, "funding-0002");
  h.controller.stop();
  h.tick(30000);
  await h.refresh();
  await h.more();
  assert.deepEqual(h.view(), emptyWalletView);
  assert.equal(h.balanceCalls.length, 2);
});

test("foreground polling rejects a changed actor and an owner exception", async t => {
  const h = harness(t, [balance(), balance("fixture-customer-b"), balance(), new Error("owner unavailable")],
    [history(["funding-0001"]), history(["funding-0002"])]);
  await h.refresh();
  h.tick(30000);
  await settle();
  assert.deepEqual(h.view(), { ...emptyWalletView, balance: denied("signed-out") });
  await h.refresh();
  h.tick(30000);
  await settle();
  assert.deepEqual(h.view(), { ...emptyWalletView, balance: denied("unavailable") });
});
test("a clock jump beyond confirmed expiry prevents continuation dispatch", async t => {
  const h = harness(t);
  await h.refresh();
  t.mock.timers.setTime(now + 130000);
  await h.more();
  assert.equal(h.historyCalls.length, 1);
  assert.deepEqual(h.view(), { ...emptyWalletView, balance: denied("signed-out") });
});

test("unchanged head poll retains older verified pages, cursor and original expiry", async t => {
  const h = harness(t, [balance(), balance(actor, now + 180000)], [
    history(["funding-0001"], "next"),
    history(["funding-0002"], "older", actor, now + 90000),
    history(["funding-0001"], "next", actor, now + 180000),
    history(["funding-0003"], null, actor, now + 170000),
  ]);
  await h.refresh();
  await h.more();
  h.tick(30000);
  await settle();
  assert.deepEqual(h.view().history.history.items.map(item => item.fundingId), ["funding-0001", "funding-0002"]);
  assert.equal(h.view().history.history.nextCursor, "older");
  assert.equal(h.view().history.expiresAt, now + 90000);
  await h.more();
  assert.equal(h.historyCalls.at(-1).cursor, "older");
  assert.equal(h.view().history.history.items.length, 3);
  assert.equal(h.view().history.expiresAt, now + 90000);
});

for (const field of ["amountYer", "postedAt", "reversesFundingId", "cursor", "items"]) {
  test("changed first-page " + field + " discards old continuation", async t => {
    const next = history(["funding-0001"], "next", actor, now + 180000);
    if (field === "cursor") next.history.nextCursor = "replacement";
    else if (field === "items") next.history.items.push(history(["funding-new"]).history.items[0]);
    else next.history.items[0][field] = field === "amountYer" ? "1" :
      field === "postedAt" ? "2026-11-27T00:00:00Z" : "funding-reversed";
    const h = harness(t, [balance(), balance(actor, now + 180000)], [
      history(["funding-0001"], "next"), history(["funding-0002"], null), next,
    ]);
    await h.refresh();
    await h.more();
    h.tick(30000);
    await settle();
    assert.deepEqual(h.view().history, next);
  });
}
test("explicit refresh clears older pages even when first page matches", async t => {
  const h = harness(t, [balance(), balance()], [
    history(["funding-0001"], "next"), history(["funding-0002"]), history(["funding-0001"], "next"),
  ]);
  await h.refresh();
  await h.more();
  await h.refresh();
  assert.deepEqual(h.view().history.history.items.map(item => item.fundingId), ["funding-0001"]);
  assert.equal(h.view().history.history.nextCursor, "next");
});

test("an elapsed refresh budget rejects a balance even before its timer callback", async t => {
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  const pending = deferred();
  const h = harness(t, [pending.promise, balance()], [history(["fresh"])]);
  await h.refresh();
  clock = 12000;
  pending.resolve(balance());
  await settle();
  assert.deepEqual(h.view(), { ...emptyWalletView, balance: denied("unavailable") });
  assert.equal(h.historyCalls.length, 0);
  assert.equal(h.balanceCalls[0].signal.aborted, true);
  await h.refresh();
  assert.equal(h.view().history.history.items[0].fundingId, "fresh");
});

test("an elapsed refresh budget rejects late history after balance admission", async t => {
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  const pending = deferred();
  const h = harness(t, [balance()], [pending.promise]);
  await h.refresh();
  assert.equal(h.view().balance.kind, "ready");
  clock = 12000;
  pending.resolve(history(["late"]));
  await settle();
  assert.deepEqual(h.view(), { ...emptyWalletView, balance: denied("unavailable") });
  assert.equal(h.historyCalls[0].signal.aborted, true);
});

test("an elapsed continuation budget preserves only confirmed history and permits retry", async t => {
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  const pending = deferred();
  const h = harness(t);
  h.histories.push(pending.promise, history(["retry"]));
  await h.refresh();
  await h.more();
  clock = 12000;
  pending.resolve(history(["late"]));
  await settle();
  assert.equal(h.view().moreError, true);
  assert.equal(h.historyCalls[1].signal.aborted, true);
  assert.deepEqual(h.view().history.history.items.map(item => item.fundingId), ["funding-0001"]);
  await h.more();
  assert.deepEqual(h.view().history.history.items.map(item => item.fundingId), ["funding-0001", "retry"]);
});

test("silent refresh cannot dispatch after the confirmed session expires before its timer runs", async t => {
  const h = harness(t);
  await h.refresh();
  t.mock.timers.setTime(now + 130000);
  h.controller.refresh(true);
  await settle();
  assert.equal(h.balanceCalls.length, 1);
  assert.deepEqual(h.view(), { ...emptyWalletView, balance: denied("signed-out") });
});

test("a failed continuation cannot retain expired owner evidence before the expiry timer runs", async t => {
  const pending = deferred();
  const h = harness(t);
  h.histories.push(pending.promise);
  await h.refresh();
  await h.more();
  t.mock.timers.setTime(now + 130000);
  pending.resolve(denied("unavailable"));
  await settle();
  assert.deepEqual(h.view(), { ...emptyWalletView, balance: denied("signed-out") });
});

test("accumulated owner history rejects conflicting or missing originals across pages", async t => {
  const first = history(["funding-reversal"], "next");
  first.history.items[0].reversesFundingId = "funding-original";
  const wrong = history(["funding-original"]);
  wrong.history.items[0].amountYer = "1";
  const repeat = history(["funding-repeated"]);
  repeat.history.items[0].reversesFundingId = "funding-original";
  const missing = history([]);
  const good = history(["funding-original"]);
  const h = harness(t, [balance()], [first, wrong, repeat, missing, good]);
  await h.refresh();
  for (let i = 0; i < 3; i++) {
    await h.more();
    assert.equal(h.view().moreError, true);
    assert.equal(h.view().history.history.nextCursor, "next");
    assert.equal(h.view().history.history.items.length, 1);
  }
  await h.more();
  assert.equal(h.view().moreError, false);
  assert.deepEqual(h.view().history.history.items.map(item => item.fundingId), ["funding-reversal", "funding-original"]);
});
