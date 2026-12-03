import assert from "node:assert/strict";
import { test } from "node:test";
import { createCaptainWalletAccess, readCaptainWallet } from "./wallet-access.ts";

const now = Date.parse("2026-12-03T00:00:00Z");
const standing = { actorId: "captain-a", version: 3, status: "APPROVED" };
const balance = (actorId = standing.actorId) => ({ actorId, currency: "YER", postedPersonalFundingYer: "9223372036854775808" });
const settle = () => new Promise(resolve => setImmediate(resolve));

function harness(t) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now });
  const requests = [];
  const owner = createCaptainWalletAccess(standing, (expected, signal) =>
    new Promise((resolve, reject) => requests.push({ expected, signal, resolve, reject })));
  const focus = owner.focus(false);
  t.after(() => focus.dispose());
  return { owner, requests, focus };
}

test("wallet only displays exact verified funding during current foreground visit", async t => {
  const { owner, requests, focus } = harness(t);
  assert.equal(requests.length, 0);
  focus.setActive(true);
  assert.deepEqual(requests[0].expected, standing);
  requests[0].resolve({ value: balance(), expiresAt: now + 60_000 });
  await settle();
  const verified = owner.getSnapshot();
  assert.equal(verified.kind, "ready");
  assert.equal(verified.balance.postedPersonalFundingYer, "9223372036854775808");
  assert.equal(Object.hasOwn(verified.balance, "availableYer"), false);
  focus.setActive(false);
  assert.equal(owner.getSnapshot().kind, "checking");
  owner.refresh(verified);
  assert.equal(requests.length, 1);
  focus.setActive(true);
  assert.equal(requests.length, 2);
  focus.setActive(false);
  assert.equal(requests[1].signal.aborted, true);
  requests[1].resolve({ value: balance(), expiresAt: now + 60_000 });
  await settle();
  assert.equal(owner.getSnapshot().kind, "checking");
});

test("mismatched, expired or rejected owner receipts never expose a balance", async t => {
  const { owner, requests, focus } = harness(t);
  focus.setActive(true);
  requests[0].resolve({ value: balance("captain-b"), expiresAt: now + 60_000 });
  await settle();
  assert.equal(owner.getSnapshot().kind, "unavailable");
  owner.refresh(owner.getSnapshot());
  requests[1].resolve({ value: balance(), expiresAt: now });
  await settle();
  assert.equal(owner.getSnapshot().kind, "unavailable");
  owner.refresh(owner.getSnapshot());
  requests[2].resolve({ value: { ...balance(), availableYer: "1" }, expiresAt: now + 60_000 });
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
  requests[0].resolve({ value: balance(), expiresAt: now + 1000 });
  await settle();
  assert.equal(owner.getSnapshot().kind, "ready");
  t.mock.timers.tick(1000);
  assert.equal(owner.getSnapshot().kind, "checking");
  assert.equal(requests.length, 2);
  t.mock.timers.tick(20_000);
  assert.equal(requests[1].signal.aborted, true);
  assert.equal(owner.getSnapshot().kind, "unavailable");
  owner.refresh(owner.getSnapshot());
  requests[2].resolve({ value: balance(), expiresAt: now + 90_000 });
  await settle();
  assert.equal(owner.getSnapshot().kind, "ready");
});

test("wallet transport rejects unsupported origins before entering the credential owner", async () => {
  let calls = 0;
  const withOwner = async () => { calls++; throw new Error("must not enter"); };
  const config = { platform: "android", development: true, identityOrigin: "http://127.0.0.1:3211", wltOrigin: "http://127.0.0.1:3213" };
  for (const change of [{ development: false }, { platform: "ios" }, { wltOrigin: "http://127.0.0.1:3212" }, { wltOrigin: undefined }]) {
    await assert.rejects(readCaptainWallet(standing, AbortSignal.timeout(1000), { ...config, ...change }, withOwner), { status: 503 });
  }
  assert.equal(calls, 0);
});

test("wallet transport binds verified Captain context and only the configured WLT GET", async t => {
  const config = { platform: "android", development: true, identityOrigin: "http://127.0.0.1:3211", wltOrigin: "http://127.0.0.1:3213" };
  const credential = Buffer.alloc(32, 9).toString("base64url");
  const signal = AbortSignal.timeout(1000);
  const fetch = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(String(url), `${config.wltOrigin}/v1/captains/me/personal-funding`);
    assert.equal(init.method, "GET");
    assert.equal(init.headers.Authorization, `Bearer ${credential}`);
    return Response.json(balance(), { headers: { "Cache-Control": "no-store" } });
  });
  const withOwner = async (lifetime, expected, mutation, read) => {
    assert.equal(lifetime, signal);
    assert.deepEqual(expected, standing);
    assert.equal(mutation, false);
    return { value: await read("http://127.0.0.1:3212", credential, standing.actorId, lifetime), expiresAt: now + 60_000 };
  };
  const result = await readCaptainWallet(standing, signal, config, withOwner);
  assert.deepEqual(result.value, balance());
  assert.equal(fetch.mock.callCount(), 1);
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
  requests[0].resolve({ value: balance(), expiresAt: now + 120_000 });
  await settle();
  const first = owner.getSnapshot();
  assert.equal(first.kind, "ready");
  t.mock.timers.tick(30_000);
  assert.equal(requests.length, 2);
  const pending = owner.getSnapshot();
  assert.equal(pending.kind, "ready");
  assert.equal(pending.refreshing, true);
  assert.equal(pending.balance, first.balance);
  assert.equal(pending.expiresAt, first.expiresAt);
  owner.refresh(pending);
  assert.equal(requests.length, 2);
  requests[1].resolve({ value: { ...balance(), postedPersonalFundingYer: "29" }, expiresAt: now + 90_000 });
  await settle();
  assert.equal(owner.getSnapshot().refreshing, false);
  assert.equal(owner.getSnapshot().balance.postedPersonalFundingYer, "29");
  t.mock.timers.tick(30_000);
  assert.equal(requests.length, 3);
  requests[2].reject(new Error("owner authorization unavailable"));
  await settle();
  assert.deepEqual(owner.getSnapshot(), { kind: "unavailable" });
});

test("prior authority expires during a stalled revalidation and no late receipt revives it", async t => {
  const { owner, requests, focus } = harness(t);
  focus.setActive(true);
  requests[0].resolve({ value: balance(), expiresAt: now + 35_000 });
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
  requests[1].resolve({ value: balance(), expiresAt: now + 90_000 });
  await settle();
  assert.deepEqual(owner.getSnapshot(), { kind: "unavailable" });
});
