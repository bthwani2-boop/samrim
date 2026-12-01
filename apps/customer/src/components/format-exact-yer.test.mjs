import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCustomerWalletBalance } from "@bthwani/wlt";
import { formatExactYer } from "./format-exact-yer.ts";

test("Customer presentation formats zero and exact owner amounts without loss of precision", () => {
  for (const amount of ["0", "1200", "9007199254740993", "9223372036854775807", "9".repeat(29)]) {
    assert.equal(formatExactYer(amount), BigInt(amount).toLocaleString("ar-YE"));
    assert.equal(formatExactYer(BigInt(amount)), BigInt(amount).toLocaleString("ar-YE"));
  }
});

test("Customer presentation rejects malformed untrusted amount text", () => {
  for (const value of ["", "01", "-1", "1.5", " 200", "1e3", "9".repeat(39)]) {
    assert.throws(() => formatExactYer(value), /INVALID_YER_AMOUNT/);
  }
});

test("Customer presentation rejects non-exact runtime types", () => {
  for (const value of [0, 1, NaN, Infinity, null, undefined, true, {}, ["1"]]) {
    assert.throws(() => formatExactYer(value), /INVALID_YER_AMOUNT/);
  }
});

test("canonical WLT aggregate text and its exact BigInt representation render identically", () => {
  const maximum = "9".repeat(38);
  const wallet = parseCustomerWalletBalance({ actorId: "customer-test", currency: "YER", balanceYer: maximum, availableYer: maximum });
  const expected = BigInt(maximum).toLocaleString("ar-YE");
  assert.equal(formatExactYer(wallet.balanceYer), expected);
  assert.equal(formatExactYer(BigInt(wallet.balanceYer)), expected);
});

test("negative and oversized BigInt cannot bypass exact nonnegative presentation admission", () => {
  for (const amount of [-1n, 10n ** 38n, "9".repeat(39)]) {
    assert.throws(() => formatExactYer(amount), /INVALID_YER_AMOUNT/);
  }
});

test("the largest bounded 20-line DSH cart preview stays exact", () => {
  const total = 20n * 9223372036854775807n * 2147483647n;
  assert.equal(formatExactYer(total), total.toLocaleString("ar-YE"));
  assert.equal(formatExactYer(total.toString()), total.toLocaleString("ar-YE"));
});
