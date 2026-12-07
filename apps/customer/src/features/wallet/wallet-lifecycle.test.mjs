import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
const fundingDates = {
  "funding-0002": "2026-11-27T00:00:00Z",
  "funding-0003": "2026-11-26T00:00:00Z",
  "funding-original": "2026-11-27T00:00:00Z",
  "funding-repeated": "2026-11-27T00:00:00Z",
  "funding-retry": "2026-11-27T00:00:00Z",
};
const cursorFor = items => {
  const tail = items.at(-1);
  return Buffer.from(tail.postedAt + "|" + tail.fundingId).toString("base64url");
};
const history = (ids, hasMore = false, actorId = actor, expiresAt = now + 120000) => {
  const items = ids.map(fundingId => ({
    fundingId, amountYer: exact, postedAt: fundingDates[fundingId] ?? "2026-11-28T00:00:00Z",
  }));
  if (hasMore) {
    const tail = items.at(-1);
    for (let i = 10 - items.length; i > 0; i--) {
      items.push({ fundingId: "a-" + tail.fundingId + "-" + i, amountYer: exact, postedAt: tail.postedAt });
    }
  }
  return { kind: "ready", history: {
    actorId, currency: "YER", hasMore, nextCursor: hasMore ? cursorFor(items) : null, items,
  }, expiresAt };
};
const firstPage = history(["funding-0001"], true).history;
const secondPage = history(["funding-0002"], true).history;
const firstCursor = firstPage.nextCursor;
const secondCursor = secondPage.nextCursor;
const firstIds = firstPage.items.map(item => item.fundingId);
const secondIds = secondPage.items.map(item => item.fundingId);
const freshItem = { fundingId: "funding-fresh", amountYer: "5", postedAt: "2026-11-29T00:00:00Z" };
function shiftedHead(expiresAt = now + 180000) {
  const items = [freshItem, ...firstPage.items.slice(0, 9)];
  return { kind: "ready", history: { ...firstPage, items, nextCursor: cursorFor(items) }, expiresAt };
}
function harness(t, balances = [balance()], histories = [history(["funding-0001"], true)]) {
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
    readBalance(signal, expectedActor, expectedFamily) {
      balanceCalls.push({ signal, expectedActor, expectedFamily });
      return take(balances);
    },
    readHistory(signal, cursor, expectedActor, expectedFamily) {
      historyCalls.push({ signal, cursor, expectedActor, expectedFamily });
      return take(histories);
    },
  }, view => views.push(view));
  t.after(() => controller.stop());
  return {
    controller, balances, histories, balanceCalls, historyCalls, views,
    view: () => views.at(-1),
    setActive(value) { active = value; },
    async refresh() { controller.refresh(views.at(-1) ?? emptyWalletView); await settle(); },
    async more() { controller.loadMore(views.at(-1) ?? emptyWalletView); await settle(); },
    tick(ms) { t.mock.timers.tick(ms); },
  };
}
test("exact owner values and actor-bound continuation", async t => {
  const h = harness(t);
  h.histories.push(history(["funding-0002"], false, actor, now + 90000));
  await h.refresh();
  assert.equal(h.view().balance.balance.balanceYer, exact);
  assert.equal(h.historyCalls[0].expectedActor, actor);
  await h.more();
  assert.equal(h.historyCalls[1].cursor, firstCursor);
  assert.equal(h.historyCalls[1].expectedActor, actor);
  assert.deepEqual(h.view().history.history.items.map(item => item.fundingId), [...firstIds, "funding-0002"]);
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
  h.controller.loadMore(h.view());
  assert.equal(h.historyCalls.length, 2);
  h.tick(12000);
  assert.equal(h.historyCalls[1].signal.aborted, true);
  assert.equal(h.view().moreError, true);
  assert.equal(h.view().loadingMore, false);
  assert.equal(h.view().balance.balance.balanceYer, exact);
  await h.more();
  assert.equal(h.historyCalls[2].cursor, firstCursor);
  assert.deepEqual(h.view().history.history.items.map(item => item.fundingId), [...firstIds, "funding-0003"]);
  stalled.resolve(history(["funding-late"]));
  await settle();
  assert.deepEqual(h.view().history.history.items.map(item => item.fundingId), [...firstIds, "funding-0003"]);
});
test("stalled continuation permits the next foreground poll", async t => {
  const stalled = deferred();
  const h = harness(t, [balance(), balance(actor, now + 180000)],
    [history(["funding-0001"], true), stalled.promise, shiftedHead()]);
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
  const repeated = history(["funding-0002"], true);
  repeated.history.nextCursor = firstCursor;
  h.histories.push(history(["funding-0001"]), repeated, history(["funding-0003"]));
  await h.refresh();
  await h.more();
  assert.equal(h.view().moreError, true);
  assert.equal(h.view().history.history.nextCursor, firstCursor);
  await h.more();
  assert.equal(h.view().moreError, true);
  assert.equal(h.view().history.history.items.length, 10);
  await h.more();
  assert.equal(h.view().moreError, false);
  assert.deepEqual(h.historyCalls.slice(1).map(call => call.cursor), [firstCursor, firstCursor, firstCursor]);
  assert.equal(h.view().history.history.items.length, 11);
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
  ["different actor", history(["funding-0002"], false, "fixture-customer-b")],
  ["expired proof", history(["funding-0002"], false, actor, now)],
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
  ], [history(["funding-0001"], false, "fixture-customer-b"), denied("unavailable")]);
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
  const previous = history(["funding-0001"]).history;
  pending.resolve({ kind: "ready", history: { ...previous, items: [freshItem, ...previous.items] }, expiresAt: now + 180000 });
  await settle();
  assert.equal(h.view().history.history.items[0].fundingId, "funding-fresh");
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
  const h = harness(t, [balance(actor, now + 15000)], [history(["funding-0001"], false, actor, now + 10000)]);
  await h.refresh();
  h.tick(10000);
  assert.deepEqual(h.view(), { ...emptyWalletView, balance: denied("signed-out") });
});
test("background and stop cancel owned work and discard late data", async t => {
  const pending = deferred();
  const h = harness(t, [balance(), balance()], [history(["funding-0001"], true), pending.promise, history(["funding-0002"])]);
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
    history(["funding-0001"], true),
    history(["funding-0002"], true, actor, now + 90000),
    history(["funding-0001"], true, actor, now + 180000),
    history(["funding-0003"], false, actor, now + 170000),
  ]);
  await h.refresh();
  await h.more();
  h.tick(30000);
  await settle();
  assert.deepEqual(h.view().history.history.items.map(item => item.fundingId), [...firstIds, ...secondIds]);
  assert.equal(h.view().history.history.nextCursor, secondCursor);
  assert.equal(h.view().history.expiresAt, now + 90000);
  await h.more();
  assert.equal(h.historyCalls.at(-1).cursor, secondCursor);
  assert.equal(h.view().history.history.items.length, 21);
  assert.equal(h.view().history.expiresAt, now + 90000);
});

for (const field of ["amountYer", "postedAt", "reversesFundingId", "cursor", "items"]) {
  test("contradictory first-page " + field + " withdraws untrusted funding evidence", async t => {
    const next = history(["funding-0001"], true, actor, now + 180000);
    if (field === "cursor") {
      next.history.items.at(-1).fundingId = "a-000000";
      next.history.nextCursor = cursorFor(next.history.items);
    } else if (field === "items") next.history.items[0].fundingId = "funding-new";
    else next.history.items[0][field] = field === "amountYer" ? "1" :
      field === "postedAt" ? "2026-11-29T00:00:00Z" : "funding-reversed";
    const h = harness(t, [balance(), balance(actor, now + 180000)], [
      history(["funding-0001"], true), history(["funding-0002"], false), next,
    ]);
    await h.refresh();
    await h.more();
    h.tick(30000);
    await settle();
    assert.deepEqual(h.view(), { ...emptyWalletView, balance: denied("unavailable") });
  });
}

test("a newly posted entry shifts the head and retires the old continuation", async t => {
  const next = shiftedHead();
  const h = harness(t, [balance(), balance(actor, now + 180000)], [
    history(["funding-0001"], true), history(["funding-0002"]), next,
  ]);
  await h.refresh();
  await h.more();
  h.tick(30000);
  await settle();
  assert.deepEqual(h.view().history, next);
});

test("explicit refresh clears older pages even when first page matches", async t => {
  const h = harness(t, [balance(), balance()], [
    history(["funding-0001"], true), history(["funding-0002"]), history(["funding-0001"], true),
  ]);
  await h.refresh();
  await h.more();
  await h.refresh();
  assert.deepEqual(h.view().history.history.items.map(item => item.fundingId), firstIds);
  assert.equal(h.view().history.history.nextCursor, firstCursor);
});

test("an elapsed refresh budget rejects a balance even before its timer callback", async t => {
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  const pending = deferred();
  const h = harness(t, [pending.promise, balance()], [history(["funding-fresh"])]);
  await h.refresh();
  clock = 12000;
  pending.resolve(balance());
  await settle();
  assert.deepEqual(h.view(), { ...emptyWalletView, balance: denied("unavailable") });
  assert.equal(h.historyCalls.length, 0);
  assert.equal(h.balanceCalls[0].signal.aborted, true);
  await h.refresh();
  assert.equal(h.view().history.history.items[0].fundingId, "funding-fresh");
});

test("an elapsed refresh budget rejects late history after balance admission", async t => {
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  const pending = deferred();
  const h = harness(t, [balance()], [pending.promise]);
  await h.refresh();
  assert.equal(h.view().balance.kind, "ready");
  clock = 12000;
  pending.resolve(history(["funding-late"]));
  await settle();
  assert.deepEqual(h.view(), { ...emptyWalletView, balance: denied("unavailable") });
  assert.equal(h.historyCalls[0].signal.aborted, true);
});

test("an elapsed continuation budget preserves only confirmed history and permits retry", async t => {
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  const pending = deferred();
  const h = harness(t);
  h.histories.push(pending.promise, history(["funding-retry"]));
  await h.refresh();
  await h.more();
  clock = 12000;
  pending.resolve(history(["funding-late"]));
  await settle();
  assert.equal(h.view().moreError, true);
  assert.equal(h.historyCalls[1].signal.aborted, true);
  assert.deepEqual(h.view().history.history.items.map(item => item.fundingId), firstIds);
  await h.more();
  assert.deepEqual(h.view().history.history.items.map(item => item.fundingId), [...firstIds, "funding-retry"]);
});

test("silent refresh cannot dispatch after the confirmed session expires before its timer runs", async t => {
  const h = harness(t);
  await h.refresh();
  t.mock.method(Date, "now", () => now + 130000);
  h.tick(30000);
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
  const first = history(["funding-reversal"], true);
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
    assert.equal(h.view().history.history.nextCursor, first.history.nextCursor);
    assert.equal(h.view().history.history.items.length, 10);
  }
  await h.more();
  assert.equal(h.view().moreError, false);
  assert.deepEqual(h.view().history.history.items.map(item => item.fundingId), [...first.history.items.map(item => item.fundingId), "funding-original"]);
});

test("an empty continuation cannot erase the owner's confirmed older funding history", async t => {
  const h = harness(t);
  h.histories.push(history([]), history(["funding-0002"]));
  await h.refresh();
  await h.more();
  assert.equal(h.view().moreError, true);
  assert.deepEqual(h.view().history.history, firstPage);
  await h.more();
  assert.equal(h.view().moreError, false);
  assert.deepEqual(h.historyCalls.slice(1).map(call => call.cursor), [firstCursor, firstCursor]);
  assert.deepEqual(h.view().history.history.items.map(item => item.fundingId), [...firstIds, "funding-0002"]);
});

test("a newer continuation is rejected without losing the confirmed prefix", async t => {
  const h = harness(t);
  const newer = history(["funding-newer"]);
  newer.history.items[0].postedAt = "2026-11-29T00:00:00Z";
  h.histories.push(newer, history(["funding-0002"]));
  await h.refresh();
  await h.more();
  assert.equal(h.view().moreError, true);
  assert.deepEqual(h.view().history.history, firstPage);
  await h.more();
  assert.equal(h.view().moreError, false);
  assert.deepEqual(h.view().history.history.items.map(item => item.fundingId), [...firstIds, "funding-0002"]);
});

test("reentrant cancellation admits only the replacement work", async t => {
  const first = deferred(), latest = deferred();
  const h = harness(t, [first.promise, latest.promise], [history(["funding-current"])]);
  h.controller.sync();
  h.balanceCalls[0].signal.addEventListener("abort", () => h.controller.sync(), { once: true });
  h.controller.sync();
  assert.equal(h.balanceCalls.length, 2);
  assert.equal(h.balanceCalls[0].signal.aborted, true);
  assert.equal(h.balanceCalls[1].signal.aborted, false);
  latest.resolve(balance());
  await settle();
  first.resolve(balance("fixture-customer-b"));
  await settle();
  assert.equal(h.view().balance.balance.actorId, actor);
  assert.equal(h.view().history.history.items[0].fundingId, "funding-current");
});

test("old view actions cannot dispatch against a replacement actor or page", async t => {
  const foreign = "fixture-customer-b";
  const h = harness(t, [balance(), balance(foreign)],
    [history(["funding-0001"], true), history(["funding-0001"], true, foreign), history(["funding-0002"], false, foreign)]);
  await h.refresh();
  const old = h.view();
  h.controller.hide();
  h.controller.sync();
  await settle();
  const replacement = h.view();
  assert.equal(replacement.balance.balance.actorId, foreign);
  assert.equal(h.controller.visible(old), emptyWalletView);
  h.controller.refresh(old);
  h.controller.loadMore(old);
  assert.equal(h.balanceCalls.length, 2);
  assert.equal(h.historyCalls.length, 2);
  h.controller.loadMore(replacement);
  await settle();
  assert.equal(h.historyCalls[2].expectedActor, foreign);
  assert.equal(h.view().history.history.items.length, 11);
  h.controller.loadMore(replacement);
  assert.equal(h.historyCalls.length, 3);
});

test("elapsed display and manual refresh cannot reuse expired session proof", async t => {
  const h = harness(t);
  await h.refresh();
  const rendered = h.view();
  t.mock.timers.setTime(now + 130000);
  assert.equal(h.controller.visible(rendered).balance.kind, "signed-out");
  assert.equal(h.controller.visible(rendered).history, null);
  h.controller.refresh(rendered);
  assert.equal(h.balanceCalls.length, 1);
  assert.equal(h.view().balance.kind, "signed-out");
});

test("manual refresh from a verified view remains bound to its actor", async t => {
  const h = harness(t, [balance(), balance("fixture-customer-b")]);
  await h.refresh();
  h.controller.refresh(h.view());
  await settle();
  assert.equal(h.balanceCalls[1].expectedActor, actor);
  assert.deepEqual(h.view(), { ...emptyWalletView, balance: denied("signed-out") });
  assert.equal(h.historyCalls.length, 1);
});

test("active wallet synchronization cannot rebind a verified foreground actor", async t => {
  const foreign = "fixture-customer-b";
  const h = harness(t, [balance(), balance(foreign), balance()],
    [history(["funding-0001"]), history(["funding-fresh"])]);
  await h.refresh();
  const previous = h.view();
  h.controller.sync();
  await settle();
  assert.equal(h.balanceCalls[1].expectedActor, actor);
  assert.deepEqual(h.view(), { ...emptyWalletView, balance: denied("signed-out") });
  assert.equal(h.historyCalls.length, 1);
  assert.equal(h.controller.visible(previous), emptyWalletView);
  await h.refresh();
  assert.equal(h.balanceCalls[2].expectedActor, actor);
  assert.equal(h.view().balance.balance.actorId, actor);
  assert.equal(h.view().history.history.items[0].fundingId, "funding-fresh");
});

test("wallet retries and polling preserve the foreground actor after private evidence is withdrawn", async t => {
  const foreign = "fixture-customer-b";
  const h = harness(t, [balance(), denied("unavailable"), balance(foreign), balance(foreign), balance()],
    [history(["funding-0001"]), history(["funding-fresh"])]);
  await h.refresh();
  await h.refresh();
  assert.deepEqual(h.view(), { ...emptyWalletView, balance: denied("unavailable") });
  h.tick(30000);
  await settle();
  assert.equal(h.balanceCalls[2].expectedActor, actor);
  assert.deepEqual(h.view(), { ...emptyWalletView, balance: denied("signed-out") });
  await h.refresh();
  assert.equal(h.balanceCalls[3].expectedActor, actor);
  assert.deepEqual(h.view(), { ...emptyWalletView, balance: denied("signed-out") });
  assert.equal(h.historyCalls.length, 1);
  await h.refresh();
  assert.equal(h.balanceCalls[4].expectedActor, actor);
  assert.equal(h.view().balance.balance.actorId, actor);
});

test("foreground withdrawal permits a newly verified actor without reusing private views", async t => {
  const foreign = "fixture-customer-b";
  const h = harness(t, [balance(), balance(foreign)],
    [history(["funding-0001"]), history(["funding-fresh"], false, foreign)]);
  await h.refresh();
  const previous = h.view();
  h.setActive(false);
  h.controller.hide();
  h.setActive(true);
  h.controller.sync();
  await settle();
  assert.equal(h.balanceCalls[1].expectedActor, undefined);
  assert.equal(h.view().balance.balance.actorId, foreign);
  assert.equal(h.controller.visible(previous), emptyWalletView);
  h.controller.refresh(previous);
  h.controller.loadMore(previous);
  assert.equal(h.balanceCalls.length, 2);
  assert.equal(h.historyCalls.length, 2);
});

test("a refresh cannot rewrite an immutable funding amount under the same identity", async t => {
  const original = history(["funding-0001"]);
  const contradictory = history(["funding-0001"]);
  contradictory.history.items[0].amountYer = "1";
  const h = harness(t, [balance(), balance()], [original, contradictory]);
  await h.refresh();
  await h.refresh();
  assert.deepEqual(h.view(), { ...emptyWalletView, balance: denied("unavailable") });
});


test("wallet foreground never combines the same actor across distinct browser families", async t => {
  const first = "12345678-1234-4234-8234-123456789abc";
  const second = "12345678-1234-4234-8234-123456789abd";
  const bound = (receipt, familyId) => ({ ...receipt, familyId });
  const h = harness(t, [bound(balance(), first)], [bound(history(["funding-0001"], true), second)]);
  await h.refresh();
  assert.equal(h.historyCalls[0].expectedFamily, first);
  assert.deepEqual(h.view(), { ...emptyWalletView, balance: denied("signed-out") });
});

test("wallet pagination and polling cannot reuse evidence of a replacement browser family", async t => {
  const first = "12345678-1234-4234-8234-123456789abc";
  const second = "12345678-1234-4234-8234-123456789abd";
  const bound = (receipt, familyId) => ({ ...receipt, familyId });
  const h = harness(t, [bound(balance(), first), bound(balance(), second), bound(balance(), first), bound(balance(), second)], [
    bound(history(["funding-0001"], true), first),
    bound(history(["funding-0002"]), second),
    bound(history(["funding-0001"], true), first),
    bound(history(["funding-0003"]), second),
  ]);
  await h.refresh();
  await h.more();
  assert.equal(h.historyCalls[1].expectedFamily, first);
  assert.deepEqual(h.view(), { ...emptyWalletView, balance: denied("signed-out") });
  await h.refresh();
  assert.equal(h.balanceCalls[1].expectedFamily, first);
  assert.deepEqual(h.view(), { ...emptyWalletView, balance: denied("signed-out") });
  h.setActive(false); h.controller.hide(); h.setActive(true);
  await h.refresh();
  assert.equal(h.view().history.familyId, first);
  h.tick(30000); await settle();
  assert.equal(h.balanceCalls.at(-1).expectedFamily, first);
  assert.deepEqual(h.view(), { ...emptyWalletView, balance: denied("signed-out") });
});


test("expired wallet presentation cannot reappear or request another page after clock rollback", async t => {
  let monotonic=100;
  t.mock.method(performance,"now",()=>monotonic);
  const h=harness(t,[balance(actor,now+500)],[history(["funding-0001"],true,actor,now+500)]);
  await h.refresh();
  const original=h.view();
  monotonic+=1000;
  t.mock.timers.setTime(now+1000);
  assert.equal(h.controller.visible(original).balance.kind,"signed-out");
  t.mock.timers.setTime(now-10000);
  assert.equal(h.controller.visible(original).balance.kind,"signed-out");
  assert.equal(h.controller.visible(original).history,null);
  h.controller.loadMore(original);
  await settle();
  assert.equal(h.historyCalls.length,1);
  assert.equal(h.view().balance.kind,"signed-out");
});

test("wallet presentation refuses an invalid monotonic anchor before contacting either owner", async t => {
  t.mock.method(performance, "now", () => -100);
  const h = harness(t, [], []);
  h.controller.sync();
  await settle();
  assert.equal(h.balanceCalls.length, 0);
  assert.equal(h.historyCalls.length, 0);
  assert.equal(h.view().balance.kind, "unavailable");
});

test("wallet borrows canonical presentation evidence without a private clock or scheduler", () => {
  const source = readFileSync(new URL("./wallet-lifecycle.ts", import.meta.url), "utf8");
  assert.match(source, /createPrivatePresentationScope\(/);
  assert.doesNotMatch(source, /createIdentityExpiryClock|scheduleCustomerEvidenceExpiry|CancelEvidenceExpiry/);
});

test("fully verified new wallet generation survives the replaced expiry but retained history does not", async t => {
  const h = harness(t, [balance(actor, now + 40000), balance(actor, now + 90000)], [
    history(["funding-0001"], false, actor, now + 40000),
    shiftedHead(now + 90000),
  ]);
  await h.refresh();
  const original = h.view();
  h.tick(30000);
  await settle();
  assert.equal(h.view().history.history.items[0].fundingId, "funding-fresh");
  const replacement = h.view();
  h.tick(10000);
  assert.equal(h.controller.visible(original), emptyWalletView);
  assert.equal(h.controller.visible(replacement), replacement);
  assert.equal(h.view().history.expiresAt, now + 90000);
});

test("wallet settlement cannot publish a result after its request budget expires during retirement", async t => {
  for (const phase of ["refresh", "page", "poll"]) {
    await t.test(phase, async t => {
      let mono = 100;
      t.mock.method(performance, "now", () => mono);
      const pending = deferred();
      const h = phase === "refresh"
        ? harness(t, [balance()], [pending.promise])
        : phase === "page"
          ? harness(t, [balance()], [history(["funding-0001"], true), pending.promise])
          : harness(t, [balance(), balance(actor, now + 180000)], [history(["funding-0001"], true), pending.promise]);
      await h.refresh();
      if (phase === "page") await h.more();
      if (phase === "poll") { h.tick(30000); await settle(); }
      const call = h.historyCalls.at(-1);
      const clear = globalThis.clearTimeout;
      let first = true;
      t.mock.method(globalThis, "clearTimeout", timer => {
        clear(timer);
        if (first) { first = false; mono = 12100; }
      });
      mono = 12099;
      pending.resolve(phase === "page" ? history(["funding-0002"]) : shiftedHead());
      await settle();
      assert.equal(call.signal.aborted, true);
      if (phase === "page") {
        assert.equal(h.view().moreError, true);
        assert.deepEqual(h.view().history.history.items.map(item => item.fundingId), firstIds);
      } else {
        assert.equal(h.view().balance.kind, "unavailable");
        assert.equal(h.view().history, null);
      }
    });
  }
});

test("wallet first balance cannot be published or dispatch history after evidence installation exhausts the request", async t => {
  let mono = 100;
  t.mock.method(performance, "now", () => mono);
  const pending = deferred();
  const h = harness(t, [pending.promise], []);
  h.controller.sync();
  await settle();
  const schedule = globalThis.setTimeout;
  let first = true;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => {
    if (first) { first = false; mono = 12100; }
    return schedule(fn, ms, ...args);
  });
  pending.resolve(balance());
  await settle();
  assert.equal(h.balanceCalls[0].signal.aborted, true);
  assert.equal(h.historyCalls.length, 0);
  assert.equal(h.views.some(view => view.balance?.kind === "ready"), false);
  assert.equal(h.view().balance.kind, "unavailable");
});

test("wallet rejects invalid raw owner expiry even when another receipt has an earlier valid bound", async t => {
  for (const expiresAt of [Infinity, NaN, now + 5000.5, Number.MAX_SAFE_INTEGER + 1]) {
    await t.test(String(expiresAt), async t => {
      const h = harness(t, [balance()], [history(["funding-0001"], true)]);
      await h.refresh();
      h.balances.push(balance(actor, expiresAt));
      await h.refresh();
      assert.equal(h.view().balance.kind, "signed-out");
      assert.equal(h.view().history, null);
      assert.equal(h.historyCalls.length, 1);
    });
    await t.test("continuation " + String(expiresAt), async t => {
      const h = harness(t, [balance()], [history(["funding-0001"], true), history(["funding-0002"], false, actor, expiresAt)]);
      await h.refresh();
      await h.more();
      assert.equal(h.view().balance.kind, "signed-out");
      assert.equal(h.view().history, null);
    });
  }
});

test("failed continuation cannot retain a projection that expires during timer retirement", async t => {
  const pending = deferred();
  const h = harness(t, [balance(actor, now + 3000)], [history(["funding-0001"], true, actor, now + 3000), pending.promise]);
  await h.refresh();
  await h.more();
  const clear = globalThis.clearTimeout;
  let first = true;
  t.mock.method(globalThis, "clearTimeout", timer => {
    clear(timer);
    if (first) { first = false; t.mock.timers.setTime(now + 3001); }
  });
  pending.resolve(denied("unavailable"));
  await settle();
  assert.equal(h.historyCalls[1].signal.aborted, true);
  assert.equal(h.view().balance.kind, "signed-out");
  assert.equal(h.view().history, null);
});
