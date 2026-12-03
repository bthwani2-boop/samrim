import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import {
  isolatedNativeWltOrigin,
  parseCustomerFundingHistory,
  parseCustomerOrderPaymentReadback,
  parseCustomerWalletBalance,
  readCurrentCustomerOrderPaymentAllocation,
} from "./index.ts";

const actorId = "wallet-one";
const checkoutId = "checkout-0001";
const allocation = {
  storeId: "store-a",
  method: "MIXED",
  totalYer: "9007199254740993",
  walletYer: "9007199254740992",
  cashYer: "1",
  currency: "YER",
  state: "ALLOCATED",
};
const result = { actorId, checkoutId, allocation };
const parse = (value) => parseCustomerOrderPaymentReadback(value, actorId, checkoutId);

test("allocation readback preserves exact YER, payment modes, release and explicit absence", () => {
  for (const value of [
    allocation,
    { ...allocation, state: "RELEASED" },
    { ...allocation, method: "COD", walletYer: "0", cashYer: allocation.totalYer },
    { ...allocation, method: "WALLET", walletYer: allocation.totalYer, cashYer: "0" },
    { ...allocation, totalYer: "9223372036854775807", walletYer: "9223372036854775806" },
    { ...allocation, totalYer: "1", method: "COD", walletYer: "0", cashYer: "1" },
    { ...allocation, storeId: "a".repeat(64) },
    null,
  ]) {
    const expected = { ...result, allocation: value };
    assert.deepEqual(parse(expected), expected);
  }
});

test("allocation readback rejects mismatched identity, checkout and invalid financial evidence", () => {
  for (const value of [
    null, [], { ...result, actorId: "wallet-two" },
    { ...result, checkoutId: "checkout-0002" },
    { ...result, extra: true }, { ...result, allocation: null, extra: true },
    { ...result, allocation: [] }, { ...result, allocation: undefined },
    ...[
      { storeId: "../bad" }, { storeId: "" }, { storeId: "a".repeat(65) },
      { method: "UNKNOWN" }, { currency: "USD" }, { state: "CAPTURED" },
      { quoteDigest: "private" }, { totalYer: 9007199254740992 }, { totalYer: "0" },
      { totalYer: "9223372036854775808", walletYer: "9223372036854775807" },
      { walletYer: "-1" }, { cashYer: "01" }, { cashYer: "2" },
      ...["", "+1", "1.0", "1e1", "1\n", "9".repeat(39), 1].flatMap((value) => [
        { totalYer: value }, { walletYer: value }, { cashYer: value },
      ]),
      { walletYer: "9223372036854775808" }, { cashYer: "9223372036854775808" },
      { method: "COD" }, { method: "WALLET" },
      { method: "MIXED", walletYer: "0", cashYer: allocation.totalYer },
      { method: "MIXED", walletYer: allocation.totalYer, cashYer: "0" },
    ].map((change) => ({ ...result, allocation: { ...allocation, ...change } })),
  ]) {
    assert.throws(() => parse(value), { status: 502 });
  }
});

test("all financial read projections reject substituted required fields", () => {
  const balance = { actorId, currency: "YER", balanceYer: "100", availableYer: "90" };
  const entry = { fundingId: "funding-001", amountYer: "100", postedAt: "2026-11-27T00:00:00Z" };
  const history = { actorId, currency: "YER", items: [entry], hasMore: false, nextCursor: null };
  for (const [original, parser] of [
    [balance, parseCustomerWalletBalance],
    [history, parseCustomerFundingHistory],
    [result, parse],
    [entry, (value) => parseCustomerFundingHistory({ ...history, items: [value] })],
    [allocation, (value) => parse({ ...result, allocation: value })],
  ]) {
    assert.deepEqual(parser(original), parser({ ...original }));
    for (const key of Object.keys(original)) {
      const { [key]: inherited, ...own } = original;
      const substituted = Object.assign(Object.create({ [key]: inherited }), own, { unrelated: true });
      assert.throws(() => parser(substituted), { status: 502 }, key);
      assert.throws(() => parser(own), { status: 502 }, key);
    }
  }
});

test("native financial admission distinguishes approved development transport from mutations", () => {
  const identity = "http://10.0.2.2:1";
  const wallet = "http://10.0.2.2:65535";
  const read = (platform, device, i, w, development = true) =>
    isolatedNativeWltOrigin(platform, device, i, w, development, "read");
  assert.equal(read("android", false, identity, wallet), wallet);
  for (const candidate of [undefined, null, [wallet], new String(wallet),
    "http://10.0.2.2:65536", "http://10.0.2.2:01", identity, "http://127.0.0.1:3213"]) {
    assert.equal(read("android", false, identity, candidate), null);
  }
  // Identity's exact origin contract excludes serialized default-port aliases.
  // WLT itself retains its explicitly admitted default port.
  assert.equal(read("android", false, "http://10.0.2.2:80", wallet), null);
  assert.equal(isolatedNativeWltOrigin("android", false, "http://10.0.2.2:80", wallet, true, "merchant-consent"), null);
  assert.equal(read("android", false, identity, "http://10.0.2.2:80"), "http://10.0.2.2:80");
  assert.equal(read("android", false, [identity], wallet), null);
  assert.equal(read("ios", false, identity, wallet), null);
  assert.equal(read("android", true, identity, wallet), null);
  assert.equal(read("android", false, identity, wallet, false), null);
  const hostIdentity = "http://127.0.0.1:3211";
  const hostWallet = "http://127.0.0.1:3213";
  for (const device of [true, false, undefined]) {
    assert.equal(read("android", device, hostIdentity, hostWallet), hostWallet);
    assert.equal(read("android", device, hostIdentity, hostWallet, false), null);
    assert.equal(isolatedNativeWltOrigin("android", device, hostIdentity, hostWallet, true, "merchant-consent"), null);
  }
  for (const wrong of ["http://localhost:3213", "http://127.0.0.1:3212", "http://127.0.0.1:3213/", "https://127.0.0.1:3213"]) {
    assert.equal(read("android", true, hostIdentity, wrong), null);
  }
  assert.equal(read("android", true, "http://127.0.0.1:3212", hostWallet), null);
  for (const invalid of ["http://127.1:3211", "http://127.0.0.1:03211", "http://127.0.0.1:3211/", "http://user@127.0.0.1:3211", "https://127.0.0.1:3211", "http://10.0.2.2:3211"]) {
    assert.equal(read("android", true, invalid, hostWallet), null);
  }
  for (const invalid of ["http://10.0.2.2:1/", "http://10.0.2.2:01", "http://user@10.0.2.2:1", "https://10.0.2.2:1", "http://127.0.0.1:1"]) {
    assert.equal(read("android", false, invalid, wallet), null);
    assert.equal(isolatedNativeWltOrigin("android", false, invalid, wallet, true, "merchant-consent"), null);
  }
  assert.equal(read("ios", true, hostIdentity, hostWallet), null);
  assert.equal(isolatedNativeWltOrigin("android", true, hostIdentity, hostWallet, true, "finance"), null);
  assert.equal(isolatedNativeWltOrigin("android", false, identity, wallet, true, "merchant-consent"), wallet);
});

test("allocation SDK sends only the known checkout and verifies real HTTP response scope", async () => {
  const bearer = Buffer.alloc(32, 9).toString("base64url");
  const requests = [];
  let reply = result;
  let status = 200;
  let headers = { "content-type": "application/json", "cache-control": "no-store" };
  const server = createServer((req, res) => {
    requests.push({ method: req.method, path: req.url, authorization: req.headers.authorization, cookie: req.headers.cookie });
    res.writeHead(status, headers);
    res.end(JSON.stringify(reply));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const read = (actor = actorId, key = checkoutId) =>
      readCurrentCustomerOrderPaymentAllocation(origin, bearer, actor, key, AbortSignal.timeout(5000));
    assert.deepEqual(await read(), result);
    assert.deepEqual(requests, [{
      method: "GET", path: `/v1/wallets/me/order-payment-allocations/${checkoutId}`,
      authorization: `Bearer ${bearer}`, cookie: undefined,
    }]);
    await assert.rejects(() => read("", checkoutId), { status: 400 });
    for (const invalidKey of [null, 12345678, "short", "a".repeat(129), "../wallet", "checkout\n"]) {
      await assert.rejects(() => read(actorId, invalidKey), { status: 400 });
    }
    assert.equal(requests.length, 1);
    reply = { ...result, allocation: null };
    assert.deepEqual(await read(), reply);
    reply = { ...result, actorId: "wallet-two" };
    await assert.rejects(() => read(), { status: 502 });
    reply = { ...result, checkoutId: "checkout-0002" };
    await assert.rejects(() => read(), { status: 502 });
    reply = result;
    headers = { ...headers, "cache-control": "public" };
    await assert.rejects(() => read(), { status: 503 });
    headers = { ...headers, "cache-control": "no-store" };
    for (const [denial, error] of [[400,"INVALID_REQUEST"], [401,"UNAUTHORIZED"], [403,"FORBIDDEN"]]) {
      status = denial;
      if (denial === 401) headers["www-authenticate"] = 'Bearer realm="wlt"';
      else delete headers["www-authenticate"];
      reply = result;
      await assert.rejects(() => read(), { status: 502 });
      reply = { error };
      await assert.rejects(() => read(), { status: denial });
    }
    status = 503;
    reply = { error: "OWNER_UNAVAILABLE" };
    await assert.rejects(() => read(), { status: 503 });
    status = 200;
    reply = result;
    assert.deepEqual(await read(), result);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
