import assert from "node:assert/strict";
import { test } from "node:test";
import { createNativeCaptainWalletReaders } from "./wallet-native-readers.ts";

const nativeSession = () => ({ actorId: "captain-a", role: "captain", sessionExpiresAt: new Date(Date.now() + 60000).toISOString() });
const standing = { actorId: "captain-a", version: 3, status: "APPROVED" };
const coverage = () => ({ actorId: standing.actorId, currency: "YER", postedPersonalFundingYer: "9223372036854775808", activeCodHoldYer: "300", debitedCodYer: "200", availableCodCoverYer: "9223372036854775308" });
const history = () => ({ actorId: standing.actorId, currency: "YER", items: [], hasMore: false, nextCursor: null });
const wallet = () => ({ actorId: standing.actorId, coverage: coverage(), history: history() });
const fundingCursor = Buffer.from("2026-12-03T00:00:00Z|funding-0001").toString("base64url");

test("wallet transport rejects absent admitted WLT origin before entering the credential owner", async () => {
  let calls = 0;
  const withOwner = async () => { calls++; throw new Error("must not enter"); };
  const readers = createNativeCaptainWalletReaders(nativeSession(), undefined, undefined, withOwner);
  const signal = AbortSignal.timeout(1000);
  await assert.rejects(readers.read(standing, signal), { status: 503 });
  await assert.rejects(readers.page(standing, fundingCursor, signal), { status: 503 });
  assert.equal(calls, 0);
});

test("wallet transport binds verified Captain context and only the configured WLT GET", async t => {
  const wltOrigin = "http://127.0.0.1:3213";
  const credential = Buffer.alloc(32, 9).toString("base64url");
  const signal = AbortSignal.timeout(1000);
  const fetch = t.mock.method(globalThis, "fetch", async (url, init) => {
    const path = new URL(String(url)).pathname;
    assert.equal(new URL(String(url)).origin, wltOrigin);
    assert.ok(["/v1/captains/me/cod-coverage", "/v1/captains/me/personal-funding/transactions"].includes(path));
    assert.equal(init.method, "GET");
    assert.equal(init.headers.Authorization, `Bearer ${credential}`);
    return Response.json(path.endsWith("/transactions") ? history() : coverage(), { headers: { "Cache-Control": "no-store" } });
  });
  const withOwner = async (lifetime, expected, initiating, family, mutation, read) => {
    assert.equal(lifetime, signal);
    assert.deepEqual(expected, standing);
    assert.equal(initiating.actorId, standing.actorId);
    assert.equal(initiating.role, "captain");
    assert.equal(family, undefined);
    assert.equal(mutation, false);
    return { value: await read("http://127.0.0.1:3212", credential, standing.actorId, lifetime), expiresAt: Date.now() + 60_000 };
  };
  const readers = createNativeCaptainWalletReaders(nativeSession(), undefined, wltOrigin, withOwner);
  const result = await readers.read(standing, signal);
  assert.deepEqual(result.value, wallet());
  assert.equal(fetch.mock.callCount(), 2);
  const cursor = Buffer.from("2026-12-03T00:00:00Z|funding-0001").toString("base64url");
  assert.deepEqual((await readers.page(standing, cursor, signal)).value, history());
  assert.equal(String(fetch.mock.calls[2].arguments[0]), wltOrigin + "/v1/captains/me/personal-funding/transactions?cursor=" + cursor);
  assert.equal(fetch.mock.callCount(), 3);
});

test("Captain native continuation must be a canonical WLT cursor before credential admission",async()=>{
  const wltOrigin="http://127.0.0.1:3213";
  let calls=0;
  const withOwner=async()=>{calls++;throw Error("invalid cursor reached credential owner")};
  for(const invalid of ["a".repeat(24),Buffer.from("2026-02-30T00:00:00Z|funding-001").toString("base64url")])await assert.rejects(createNativeCaptainWalletReaders(nativeSession(),undefined,wltOrigin,withOwner).page(standing,invalid,AbortSignal.timeout(1000)),{status:400});
  assert.equal(calls,0);
});
