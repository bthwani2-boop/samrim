import assert from "node:assert/strict";
import { test } from "node:test";
import { createCaptainWalletAccess } from "./wallet-access.ts";

const now = Date.parse("2026-12-03T00:00:00Z");
const standing = { actorId: "captain-a", version: 3, status: "APPROVED" };
const balance = (actorId = standing.actorId) => ({ actorId, currency: "YER", postedPersonalFundingYer: "9223372036854775808", activeCodHoldYer: "300", debitedCodYer: "200", availableCodCoverYer: "9223372036854775308" });
const history = (actorId = standing.actorId, items = [], nextCursor = null) =>
  ({ actorId, currency: "YER", items, hasMore: nextCursor !== null, nextCursor });
const wallet = (value = balance(), page = history(value.actorId)) => ({ actorId: value.actorId, coverage: value, history: page });
const settle = () => new Promise(resolve => setImmediate(resolve));

function harness(t) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now });
  const requests = [];
  const pages = [];
  const owner = createCaptainWalletAccess(standing, (expected, signal) =>
    new Promise((resolve, reject) => requests.push({ expected, signal, resolve, reject })),
    (expected, cursor, signal) => new Promise((resolve, reject) => pages.push({ expected, cursor, signal, resolve, reject })));
  const focus = owner.focus(false, () => true);
  t.after(() => focus.dispose());
  return { owner, requests, focus, pages };
}

test("wallet only displays exact verified funding during current foreground visit", async t => {
  const { owner, requests, focus } = harness(t);
  assert.equal(requests.length, 0);
  focus.setActive(true);
  assert.deepEqual(requests[0].expected, standing);
  requests[0].resolve({ value: wallet(), expiresAt: now + 60_000 });
  await settle();
  const verified = owner.getSnapshot();
  assert.equal(verified.kind, "ready");
  assert.equal(verified.coverage.postedPersonalFundingYer, "9223372036854775808");
  assert.equal(verified.coverage.availableCodCoverYer, "9223372036854775308");
  assert.equal(Object.hasOwn(verified.coverage, "availableYer"), false);
  focus.setActive(false);
  assert.equal(owner.getSnapshot().kind, "checking");
  owner.refresh(verified);
  assert.equal(requests.length, 1);
  focus.setActive(true);
  assert.equal(requests.length, 2);
  focus.setActive(false);
  assert.equal(requests[1].signal.aborted, true);
  requests[1].resolve({ value: wallet(), expiresAt: now + 60_000 });
  await settle();
  assert.equal(owner.getSnapshot().kind, "checking");
});

test("mismatched, expired or rejected owner receipts never expose a balance", async t => {
  const { owner, requests, focus } = harness(t);
  focus.setActive(true);
  requests[0].resolve({ value: wallet(balance("captain-b")), expiresAt: now + 60_000 });
  await settle();
  assert.equal(owner.getSnapshot().kind, "unavailable");
  owner.refresh(owner.getSnapshot());
  requests[1].resolve({ value: wallet(), expiresAt: now });
  await settle();
  assert.equal(owner.getSnapshot().kind, "unavailable");
  owner.refresh(owner.getSnapshot());
  requests[2].resolve({ value: wallet({ ...balance(), availableYer: "1" }), expiresAt: now + 60_000 });
  await settle();
  assert.equal(owner.getSnapshot().kind, "unavailable");
  owner.refresh(owner.getSnapshot());
  requests[3].reject(new Error("owner unavailable"));
  await settle();
  assert.equal(owner.getSnapshot().kind, "unavailable");
});

test("session expiry and request deadline withdraw data and admit recovery", async t => {
  const { owner, requests, focus } = harness(t);
  focus.setActive(true);
  requests[0].resolve({ value: wallet(), expiresAt: now + 1000 });
  await settle();
  assert.equal(owner.getSnapshot().kind, "ready");
  t.mock.timers.tick(1000);
  assert.equal(owner.getSnapshot().kind, "checking");
  assert.equal(requests.length, 2);
  t.mock.timers.tick(20_000);
  assert.equal(requests[1].signal.aborted, true);
  assert.equal(owner.getSnapshot().kind, "unavailable");
  owner.refresh(owner.getSnapshot());
  requests[2].resolve({ value: wallet(), expiresAt: now + 90_000 });
  await settle();
  assert.equal(owner.getSnapshot().kind, "ready");
});

test("an unavailable view from a retired visit cannot refresh a replacement visit", async t => {
  const { owner, requests, focus } = harness(t);
  focus.setActive(true);
  requests[0].reject(new Error("old owner failure"));
  await settle();
  const retired = owner.getSnapshot();
  assert.equal(retired.kind, "unavailable");
  focus.setActive(false);
  focus.setActive(true);
  requests[1].reject(new Error("new owner failure"));
  await settle();
  assert.equal(owner.getSnapshot().kind, "unavailable");
  owner.refresh(retired);
  assert.equal(requests.length, 2);
  owner.refresh(owner.getSnapshot());
  assert.equal(requests.length, 3);
});
test("foreground revalidation preserves only the current unexpired balance and exposes its pending state", async t => {
  const { owner, requests, focus } = harness(t);
  focus.setActive(true);
  requests[0].resolve({ value: wallet(), expiresAt: now + 120_000 });
  await settle();
  const first = owner.getSnapshot();
  assert.equal(first.kind, "ready");
  t.mock.timers.tick(30_000);
  assert.equal(requests.length, 2);
  const pending = owner.getSnapshot();
  assert.equal(pending.kind, "ready");
  assert.equal(pending.refreshing, true);
  assert.equal(pending.coverage, first.coverage);
  assert.equal(pending.expiresAt, first.expiresAt);
  owner.refresh(pending);
  assert.equal(requests.length, 2);
  requests[1].resolve({ value: wallet({ ...balance(), postedPersonalFundingYer: "529", activeCodHoldYer: "300", debitedCodYer: "200", availableCodCoverYer: "29" }), expiresAt: now + 90_000 });
  await settle();
  assert.equal(owner.getSnapshot().refreshing, false);
  assert.equal(owner.getSnapshot().coverage.postedPersonalFundingYer, "529");
  assert.equal(owner.getSnapshot().coverage.availableCodCoverYer, "29");
  t.mock.timers.tick(30_000);
  assert.equal(requests.length, 3);
  requests[2].reject(new Error("owner authorization unavailable"));
  await settle();
  assert.deepEqual(owner.getSnapshot(), { kind: "unavailable" });
});

test("prior authority expires during a stalled revalidation and no late receipt revives it", async t => {
  const { owner, requests, focus } = harness(t);
  focus.setActive(true);
  requests[0].resolve({ value: wallet(), expiresAt: now + 35_000 });
  await settle();
  t.mock.timers.tick(30_000);
  assert.equal(owner.getSnapshot().kind, "ready");
  assert.equal(owner.getSnapshot().refreshing, true);
  t.mock.timers.tick(5_000);
  assert.deepEqual(owner.getSnapshot(), { kind: "checking" });
  assert.equal(requests.length, 2);
  t.mock.timers.tick(15_000);
  assert.equal(requests[1].signal.aborted, true);
  assert.deepEqual(owner.getSnapshot(), { kind: "unavailable" });
  requests[1].resolve({ value: wallet(), expiresAt: now + 90_000 });
  await settle();
  assert.deepEqual(owner.getSnapshot(), { kind: "unavailable" });
});

const fundingItems = Array.from({ length: 10 }, (_, i) => ({
  fundingId: "funding-" + String(19 - i), amountYer: "1", postedAt: "2026-12-03T00:00:00Z",
}));
const fundingCursor = Buffer.from(fundingItems.at(-1).postedAt + "|" + fundingItems.at(-1).fundingId).toString("base64url");
const firstFundingPage = history(standing.actorId, fundingItems, fundingCursor);
const olderFundingPage = history(standing.actorId, [{ ...fundingItems[0], fundingId: "funding-09" }]);

test("Captain history continuation binds the current view, preserves earliest expiry and refreshes changed history", async t => {
  const { owner, requests, focus, pages } = harness(t);
  focus.setActive(true);
  requests[0].resolve({ value: wallet(balance(), firstFundingPage), expiresAt: now + 60_000 });
  await settle();
  const first = owner.getSnapshot();
  assert.equal(first.kind, "ready");
  owner.loadMore(first);
  owner.loadMore(first);
  assert.equal(pages.length, 1);
  assert.deepEqual(pages[0].expected, standing);
  assert.equal(pages[0].cursor, fundingCursor);
  assert.equal(owner.getSnapshot().loadingMore, true);
  pages[0].resolve({ value: olderFundingPage, expiresAt: now + 90_000 });
  await settle();
  assert.equal(owner.getSnapshot().history.items.length, 11);
  assert.equal(owner.getSnapshot().expiresAt, now + 60_000);
  t.mock.timers.tick(30_000);
  requests[1].resolve({ value: wallet(balance(), firstFundingPage), expiresAt: now + 120_000 });
  await settle();
  assert.equal(owner.getSnapshot().history.items.length, 11);
  assert.equal(owner.getSnapshot().expiresAt, now + 60_000);
  owner.refresh(owner.getSnapshot());
  const items = [{ ...fundingItems[0], fundingId: "funding-new", postedAt: "2026-12-04T00:00:00Z" },
    ...fundingItems.slice(0, 9)];
  const nextCursor = Buffer.from(items.at(-1).postedAt + "|" + items.at(-1).fundingId).toString("base64url");
  const next = history(standing.actorId, items, nextCursor);
  requests[2].resolve({ value: wallet(balance(), next), expiresAt: now + 120_000 });
  await settle();
  assert.deepEqual(owner.getSnapshot().history, next);
  assert.equal(owner.getSnapshot().expiresAt, now + 120_000);
});

test("Captain history rejects a foreign continuation and discards late pages after blur", async t => {
  const { owner, requests, focus, pages } = harness(t);
  focus.setActive(true);
  requests[0].resolve({ value: wallet(balance(), firstFundingPage), expiresAt: now + 60_000 });
  await settle();
  owner.loadMore(owner.getSnapshot());
  pages[0].resolve({ value: { ...olderFundingPage, actorId: "captain-b" }, expiresAt: now + 90_000 });
  await settle();
  assert.deepEqual(owner.getSnapshot(), { kind: "unavailable" });
  owner.refresh(owner.getSnapshot());
  requests[1].resolve({ value: wallet(balance(), firstFundingPage), expiresAt: now + 60_000 });
  await settle();
  owner.loadMore(owner.getSnapshot());
  focus.setActive(false);
  assert.equal(pages[1].signal.aborted, true);
  pages[1].resolve({ value: olderFundingPage, expiresAt: now + 90_000 });
  await settle();
  assert.deepEqual(owner.getSnapshot(), { kind: "checking" });
});

test("Captain history never publishes a continuation after the prior authority expires", async t => {
  const { owner, requests, focus, pages } = harness(t);
  focus.setActive(true);
  requests[0].resolve({ value: wallet(balance(), firstFundingPage), expiresAt: now + 1000 });
  await settle();
  owner.loadMore(owner.getSnapshot());
  t.mock.timers.tick(1000);
  assert.deepEqual(owner.getSnapshot(), { kind: "checking" });
  pages[0].resolve({ value: olderFundingPage, expiresAt: now + 90_000 });
  await settle();
  assert.deepEqual(owner.getSnapshot(), { kind: "unavailable" });
});
test("Captain rejects a contradictory immutable funding fact on refresh", async t => {
  const { owner, requests, focus } = harness(t);
  const original = history(standing.actorId, [fundingItems[0]]);
  const contradiction = history(standing.actorId, [{ ...fundingItems[0], amountYer: "2" }]);
  focus.setActive(true);
  requests[0].resolve({ value: wallet(balance(), original), expiresAt: now + 60_000 });
  await settle();
  owner.refresh(owner.getSnapshot());
  requests[1].resolve({ value: wallet(balance(), contradiction), expiresAt: now + 60_000 });
  await settle();
  assert.deepEqual(owner.getSnapshot(), { kind: "unavailable" });
});

test("wallet cannot regain expired financial evidence after a wall clock rollback", async t => {
  let mono = 100;
  t.mock.method(performance, "now", () => mono);
  const { owner, requests, focus } = harness(t);
  focus.setActive(true);
  requests[0].resolve({ value: wallet(), expiresAt: now + 500 });
  await settle();
  const original = owner.getSnapshot();
  assert.equal(original.kind, "ready");
  mono += 1000;
  t.mock.timers.setTime(now + 1000);
  assert.equal(owner.getSnapshot().kind, "checking");
  t.mock.timers.setTime(now - 10000);
  assert.equal(owner.getSnapshot().kind, "checking");
  owner.refresh(original);
  assert.equal(requests.length, 1);
});

test("wallet presentation rejects a corrupt operation clock even with a supplied receipt clock", async t => {
  for (const invalid of [90, -1, NaN]) {
    await t.test(String(invalid), async child => {
      let mono = 100;
      child.mock.method(performance, "now", () => mono);
      const requests = [];
      const owner = createCaptainWalletAccess(standing, (_expected, signal) =>
        new Promise(resolve => requests.push({ signal, resolve })), async () => assert.fail("unexpected page"), () => now);
      const focus = owner.focus(true, () => true);
      child.after(() => focus.dispose());
      assert.equal(requests.length, 1);
      mono = invalid;
      requests[0].resolve({ value: wallet(), expiresAt: now + 60_000 });
      await settle();
      assert.equal(owner.getSnapshot().kind, "unavailable");
      assert.equal(requests[0].signal.aborted, true);
    });
  }
});
