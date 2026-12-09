import assert from "node:assert/strict";
import test from "node:test";
import { isIdentityActorId } from "@bthwani/identity";
import { mergeFundingHistory, parseFundingHistory, reconcileFundingHistory } from "./funding-history.ts";
import { parseCustomerWalletBalance } from "./wallet-balance.ts";
import { readCurrentCaptainPersonalFundingTransactions, readCurrentCustomerWalletTransactions } from "./wallet-read.ts";

const id = "funding-boundary";
const stamp = "2026-11-20T00:00:00.123456Z";
const cursor = Buffer.from(stamp + "|" + id).toString("base64url");
const older = { fundingId: "funding-older", amountYer: "9007199254740993", postedAt: "2026-11-20T00:00:00.123455Z" };
const page = items => ({ actorId: "customer-one", currency: "YER", items, hasMore: false, nextCursor: null });

test("an immutable funding identity cannot reappear beyond its own keyset boundary", () => {
  assert.deepEqual(parseFundingHistory(page([older]), cursor), page([older]));
  assert.throws(() => parseFundingHistory(page([{ ...older, fundingId: id }]), cursor), { status: 502 });
  assert.throws(() => parseFundingHistory(page([older, { ...older, fundingId: id, postedAt: "2026-11-19T00:00:00Z" }]), cursor), { status: 502 });
  assert.deepEqual(parseFundingHistory(page([]), cursor), page([]));
});

test("canonical Go cursor precision and ASCII key order survive all fractional widths", () => {
  for (const fraction of ["", ".1", ".12", ".123", ".1234", ".12345", ".123456"]) {
    const postedAt = "2026-11-20T00:00:00" + fraction + "Z";
    const items = Array.from({ length: 10 }, (_, index) => ({ fundingId: "funding-" + (19-index), amountYer: "1", postedAt }));
    const nextCursor = Buffer.from(postedAt + "|" + items.at(-1).fundingId).toString("base64url");
    const current = { ...page(items), hasMore: true, nextCursor };
    assert.deepEqual(parseFundingHistory(current), current);
    assert.deepEqual(parseFundingHistory(page([{ ...items.at(-1), fundingId: "funding-09" }]), nextCursor), page([{ ...items.at(-1), fundingId: "funding-09" }]));
  }
});

test("funding cursor encoder accepts only the bounded canonical owner key", async () => {
  const { encodeFundingHistoryCursor, fundingKey } = await import("./funding-cursor.ts");
  for (const fractional of ["000000", "100000", "123450", "123456"]) {
    const value = "2026-11-20T00:00:00." + fractional;
    const key = fundingKey(value + "Z", id);
    assert.equal(key.timestamp, value);
    const expected = fractional.replace(/0+$/, "");
    assert.equal(encodeFundingHistoryCursor(key),
      Buffer.from(value.slice(0, 19) + (expected ? "." + expected : "") + "Z|" + id).toString("base64url"));
  }
  for (const timestamp of ["", "2026-02-30T00:00:00.000000", "2026-11-20T00:00:00." + "0".repeat(200000), "2026-11-20T00:00:00.1", "2026-11-20T00:00:00.123456Z"]) {
    assert.throws(() => encodeFundingHistoryCursor({ timestamp, fundingId: id }), { status: 502 });
  }
  assert.throws(() => encodeFundingHistoryCursor({ timestamp: "2026-11-20T00:00:00.000000", fundingId: "bad" }), { status: 502 });
});

test("individual funding is positive int64 decimal text while aggregate balances may exceed int64", () => {
  for (const amountYer of ["1", "9007199254740993", "9223372036854775807"]) {
    const record = { ...older, amountYer };
    assert.deepEqual(parseFundingHistory(page([record])), page([record]));
  }
  for (const amountYer of ["0", "9223372036854775808", "9".repeat(38), "01", "-1", "+1", "1e3", "1.0", "1\n", 1]) {
    assert.throws(() => parseFundingHistory(page([{ ...older, amountYer }])), { status: 502 });
  }
  for (const balanceYer of ["0", "9223372036854775808", "9".repeat(38)]) {
    const snapshot = { actorId: "customer-one", currency: "YER", balanceYer, availableYer: balanceYer };
    assert.deepEqual(parseCustomerWalletBalance(snapshot), snapshot);
  }
  for (const balanceYer of ["9".repeat(39), "-1", "01", "1\n", 1]) {
    assert.throws(() => parseCustomerWalletBalance({ actorId: "customer-one", currency: "YER", balanceYer, availableYer: "0" }), { status: 502 });
  }
  assert.throws(() => parseCustomerWalletBalance({ actorId: "customer-one", currency: "YER", balanceYer: "1", availableYer: "2" }), { status: 502 });
});


test("malformed history cursors are rejected as invalid input before owner HTTP dispatch", async t => {
  const valid = Buffer.from("2026-11-20T00:00:00Z|funding-001").toString("base64url");
  const enc = text => Buffer.from(text).toString("base64url");
  const malformed = [
    null, [], [valid], {}, 1, "", "short", "a".repeat(24), valid + "=", valid + "\n",
    enc("2026-02-30T00:00:00Z|funding-001"),
    enc("2026-11-20T00:00:00.100Z|funding-001"),
    enc("2026-11-20T00:00:00.1234567891Z|funding-001"),
    enc("2026-11-20T00:00:00.123456001Z|funding-001"),
    enc("2026-11-20T00:00:00.123456789Z|funding-001"),
    enc("0000-12-31T23:59:59Z|funding-001"),
    enc("0001-01-01T00:00:00Z|funding-001"),
    enc("2026-11-20T00:00:00+00:00|funding-001"),
    enc("2026-11-20T24:00:00Z|funding-001"),
    enc("2026-11-20T00:00:00Z|short"),
    enc("2026-11-20T00:00:00Z|funding-001|extra"),
    enc("2026-11-20T00:00:00Z|funding-ä"),
  ];
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const padded = valid;
  assert.notEqual(padded.length % 4, 0);
  malformed.push(padded.slice(0, -1) + alphabet[alphabet.indexOf(padded.at(-1)) + 1]);
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    return Response.json(page([]), { headers: { "Cache-Control": "no-store" } });
  });
  const origin = "http://127.0.0.1:3203";
  const token = Buffer.alloc(32, 9).toString("base64url");
  for (const cursor of malformed) {
    await assert.rejects(
      () => readCurrentCustomerWalletTransactions(origin, token, "customer-one", AbortSignal.timeout(1000), cursor),
      { status: 400 },
    );
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("canonical cursor reaches a real isolated HTTP owner and constrains the received page", async () => {
  const { createServer } = await import("node:http");
  const { once } = await import("node:events");
  const bearer = Buffer.alloc(32, 9).toString("base64url");
  const sent = [];
  let result = page([older]);
  const server = createServer((req, res) => {
    sent.push([req.method, req.url, req.headers.authorization]);
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(result));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const origin = "http://127.0.0.1:" + server.address().port;
    const read = key => readCurrentCustomerWalletTransactions(origin, bearer, "customer-one", AbortSignal.timeout(2000), key);
    assert.deepEqual(await read(cursor), result);
    assert.deepEqual(sent, [["GET", "/v1/wallets/me/transactions?cursor=" + cursor, "Bearer " + bearer]]);
    result = page([{ ...older, postedAt: stamp, fundingId: id }]);
    await assert.rejects(() => read(cursor), { status: 502 });
    result = page([]);
    assert.deepEqual(await read(cursor), result);
    assert.equal(sent.length, 3);
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});


test("funding timestamps and cursors cannot exceed the PostgreSQL owner domain", () => {
  for (const postedAt of [
    "2026-11-20T00:00:00.123456001Z", "2026-11-20T00:00:00.123456789Z",
    "0000-12-31T23:59:59Z", "0001-01-01T00:00:00Z",
  ]) {
    const entry = { ...older, postedAt };
    assert.throws(() => parseFundingHistory(page([entry])), { status: 502 });
    const key = Buffer.from(postedAt + "|" + id).toString("base64url");
    assert.throws(() => parseFundingHistory(page([]), key), { status: 502 });
  }
  for (const postedAt of ["0001-01-01T00:00:00.000001Z", "9999-12-31T23:59:59.999999Z"]) {
    const entry = { ...older, postedAt };
    assert.deepEqual(parseFundingHistory(page([entry])), page([entry]));
  }
});

test("reversal links and page continuation must be internally consistent", () => {
  const reversal = { ...older, reversesFundingId: "funding-original" };
  assert.deepEqual(parseFundingHistory(page([reversal]), cursor), page([reversal]));
  assert.throws(() => parseFundingHistory(page([reversal])), { status: 502 });
  for (const original of [older.fundingId, "", null, 123]) {
    assert.throws(() => parseFundingHistory(page([{ ...older, reversesFundingId: original }])), { status: 502 });
  }
  for (const malformed of [
    { ...page([older]), hasMore: true, nextCursor: cursor },
    { ...page([]), nextCursor: cursor },
    { ...page([]), hasMore: true, nextCursor: null },
  ]) {
    assert.throws(() => parseFundingHistory(malformed), { status: 502 });
  }
});

test("all customer financial projections preserve the Identity UTF-8 actor domain", async () => {
  const { parseCustomerOrderPaymentReadback } = await import("./order-payment-readback.ts");
  const { readCurrentCustomerOrderPaymentAllocation } = await import("./wallet-read.ts");
  const checkoutId = "checkout-0001";
  for (const [actorId, admitted] of [
    ["a".repeat(127), true], ["a".repeat(128), true], ["a".repeat(129), false],
    ["\u0639".repeat(64), true], ["\u0639".repeat(65), false],
    ["\u{1F600}".repeat(32), true], ["\u{1F600}".repeat(33), false],
    ["\uFEFFactor", true], ["actor\u00A0", false], ["\u2003actor", false],
    ["a\u0000b", false], ["a\u0085b", false], ["a\uD800", false],
  ]) {
    assert.equal(isIdentityActorId(actorId), admitted);
    const balance = {actorId, currency: "YER", balanceYer: "1", availableYer: "1"};
    const history = { ...page([]), actorId };
    const allocation = {actorId, checkoutId, allocation: null};
    for (const [parse, expected] of [
      [() => parseCustomerWalletBalance(balance), balance],
      [() => parseFundingHistory(history), history],
      [() => parseCustomerOrderPaymentReadback(allocation, actorId, checkoutId), allocation],
    ]) {
      if (admitted) assert.deepEqual(parse(), expected);
      else assert.throws(parse, {status: 502});
    }
    if (!admitted) await assert.rejects(
      readCurrentCustomerOrderPaymentAllocation("http://127.0.0.1:1", "invalid", actorId, checkoutId, AbortSignal.timeout(100)), {status: 400});
  }
});

test("funding history cannot hide or inject transactions through non-JSON array properties", () => {
  let invoked = 0;
  const hidden = [older];
  hidden[Symbol.iterator] = () => { invoked++; return [][Symbol.iterator](); };
  const accessor = [older];
  Object.defineProperty(accessor, "0", { get() { invoked++; return older; } });
  const inherited = Array(1);
  Object.setPrototypeOf(inherited, Object.assign(Object.create(Array.prototype), { 0: older }));
  for (const items of [hidden, accessor, inherited, Object.assign([older], { extra: true })]) {
    assert.throws(() => parseFundingHistory(page(items)), { status: 502 });
  }
  assert.equal(invoked, 0);
  assert.deepEqual(parseFundingHistory(page([older])), page([older]));
});

test("visible funding reversals preserve the original journal identity, amount and instant", () => {
  const original = { ...older, fundingId: "funding-original" };
  const reversal = { ...older, fundingId: "funding-reversal", reversesFundingId: original.fundingId };
  assert.deepEqual(parseFundingHistory(page([reversal, original])), page([reversal, original]));
  const invalid = [
    [reversal, { ...original, amountYer: "1" }],
    [reversal, { ...reversal, fundingId: "funding-repeated" }],
    [reversal, { ...original, reversesFundingId: "funding-third" }],
    [{ ...original, postedAt: stamp }, reversal],
  ];
  for (const items of invalid) assert.throws(() => parseFundingHistory(page(items)), { status: 502 });
});

test("accumulated funding history admits only the exact descending continuation", () => {
  const items = Array.from({ length: 10 }, (_, i) => ({
    fundingId: "funding-" + (19 - i), amountYer: "1", postedAt: stamp,
  }));
  const nextCursor = Buffer.from(stamp + "|" + items.at(-1).fundingId).toString("base64url");
  const first = parseFundingHistory({ ...page(items), hasMore: true, nextCursor });
  const good = parseFundingHistory(page([older]), nextCursor);
  assert.deepEqual(mergeFundingHistory(first, good), page([...items, older]));
  // A separately valid first page is not necessarily a valid continuation.
  const newer = parseFundingHistory(page([{ ...older, postedAt: "2026-11-21T00:00:00Z" }]));
  assert.throws(() => mergeFundingHistory(first, newer), { status: 502 });
});

test("funding accumulation rejects forged continuation boundaries and repeated keys", () => {
  const items = Array.from({ length: 10 }, (_, i) => ({
    fundingId: "funding-" + (19 - i), amountYer: "1", postedAt: stamp,
  }));
  const nextCursor = Buffer.from(stamp + "|" + items.at(-1).fundingId).toString("base64url");
  const first = parseFundingHistory({ ...page(items), hasMore: true, nextCursor });
  const good = parseFundingHistory(page([older]), nextCursor);
  assert.throws(() => mergeFundingHistory({ ...first, nextCursor: cursor }, good), { status: 502 });
  assert.throws(() => mergeFundingHistory(first, page([items[0]])), { status: 502 });
  // The owner asserted that at least one older immutable entry exists.
  // An empty response cannot complete this known continuation.
  assert.throws(() => mergeFundingHistory(first, page([])), { status: 502 });
});


test("wallet balance and history require the verified actor before dispatch and reject foreign owner results", async () => {
  const { createServer } = await import("node:http");
  const { once } = await import("node:events");
  const { readCurrentCustomerWallet } = await import("./wallet-read.ts");
  const token = Buffer.alloc(32, 9).toString("base64url");
  const balance = actorId => ({ actorId, currency: "YER", balanceYer: "12", availableYer: "12" });
  const history = actorId => ({ ...page([]), actorId });
  let replyActor = "other-customer";
  let calls = 0;
  const server = createServer((req, res) => {
    calls++;
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(req.url.includes("/transactions") ? history(replyActor) : balance(replyActor)));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const origin = "http://127.0.0.1:" + server.address().port;
    for (const [read, expected] of [[readCurrentCustomerWallet, balance], [readCurrentCustomerWalletTransactions, history], [readCurrentCaptainPersonalFundingTransactions, history]]) {
      for (const actor of [undefined, null, "", {}, ["customer-one"], "customer-one\n"]) {
        const before = calls;
        await assert.rejects(() => read(origin, token, actor, AbortSignal.timeout(2000)), { status: 400 });
        assert.equal(calls, before);
      }
      replyActor = "other-customer";
      await assert.rejects(() => read(origin, token, "customer-one", AbortSignal.timeout(2000)), { status: 502 });
      replyActor = "customer-one";
      assert.deepEqual(await read(origin, token, "customer-one", AbortSignal.timeout(2000)), expected("customer-one"));
    }
    assert.equal(calls, 6);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test("fresh funding head reconciles immutable rows and rejects omissions in its covered range", () => {
  const items = Array.from({ length: 10 }, (_, i) => ({ fundingId: "funding-" + (19 - i), amountYer: "1", postedAt: stamp }));
  const nextCursor = Buffer.from(stamp + "|" + items.at(-1).fundingId).toString("base64url");
  const head = { ...page(items), hasMore: true, nextCursor };
  const previous = mergeFundingHistory(head, page([older]));
  const inserted = { ...items[0], fundingId: "funding-new", postedAt: "2026-11-21T00:00:00Z" };
  const shifted = [inserted, ...items.slice(0, 9)];
  const fresh = { ...page(shifted), hasMore: true, nextCursor: Buffer.from(stamp + "|" + shifted.at(-1).fundingId).toString("base64url") };
  assert.deepEqual(reconcileFundingHistory(previous, head, true), { history: previous, retained: true });
  assert.deepEqual(reconcileFundingHistory(previous, head, false), { history: head, retained: false });
  assert.deepEqual(reconcileFundingHistory(previous, fresh, true), { history: fresh, retained: false });
  for (const changed of [
    { ...items[0], amountYer: "2" },
    { ...items[0], postedAt: "2026-11-21T00:00:00Z" },
    { ...items[0], reversesFundingId: "funding-other" },
    inserted,
  ]) {
    assert.throws(() => reconcileFundingHistory(previous, { ...head, items: [changed, ...items.slice(1)] }, true), { status: 502 });
  }
  assert.throws(() => reconcileFundingHistory(previous, page([]), true), { status: 502 });
  assert.throws(() => reconcileFundingHistory(head, page(items), true), { status: 502 });
  assert.throws(() => reconcileFundingHistory(previous, { ...head, actorId: "customer-other" }, true), { status: 502 });
});

test("refresh admits newly posted reversals without mutating their original", () => {
  const original = { ...older, fundingId: "funding-original" };
  const reversal = { ...original, fundingId: "funding-reversal", postedAt: stamp, reversesFundingId: original.fundingId };
  const previous = page([original]);
  const next = page([reversal, original]);
  assert.deepEqual(reconcileFundingHistory(previous, next, true), { history: next, retained: false });
  assert.throws(() => reconcileFundingHistory(next, previous, true), { status: 502 });
  assert.throws(() => reconcileFundingHistory(next, page([{ ...reversal, amountYer: "1" }, { ...original, amountYer: "1" }]), true), { status: 502 });
});

test("financial projections reject non-JSON prototypes even with exact own fields", () => {
  const balance = { actorId: "customer-one", currency: "YER", balanceYer: "10", availableYer: "5" };
  const foreign = Object.assign(Object.create({ inherited: true }), balance);
  const exoticItems = Object.setPrototypeOf([older], Object.create(Array.prototype));
  assert.throws(() => parseCustomerWalletBalance(foreign), { status: 502 });
  assert.throws(() => parseFundingHistory(page(exoticItems)), { status: 502 });
  assert.deepEqual(parseCustomerWalletBalance(Object.assign(Object.create(null), balance)), balance);
});

test("merged and reconciled financial history remains deeply immutable", () => {
  const entries = Array.from({ length: 10 }, (_, i) => ({
    fundingId: "funding-" + (19 - i), amountYer: "1", postedAt: "2026-11-27T00:00:00Z",
  }));
  const head = { ...page(entries), hasMore: true,
    nextCursor: Buffer.from(entries[9].postedAt + "|" + entries[9].fundingId).toString("base64url") };
  const tail = { ...head, items: [{ ...entries[9], fundingId: "funding-09" }], hasMore: false, nextCursor: null };
  const merged = mergeFundingHistory(head, tail);
  const reconciled = reconcileFundingHistory(merged, head, true);
  for (const value of [merged, reconciled.history]) {
    assert.ok(Object.isFrozen(value));
    assert.ok(Object.isFrozen(value.items));
    assert.ok(value.items.every(Object.isFrozen));
    assert.throws(() => value.items.pop(), TypeError);
  }
});
