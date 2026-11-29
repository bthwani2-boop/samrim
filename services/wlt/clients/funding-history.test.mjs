import assert from "node:assert/strict";
import test from "node:test";
import { parseCustomerFundingHistory } from "./funding-history.ts";
import { parseCustomerWalletBalance } from "./wallet-balance.ts";

const id = "funding-boundary";
const stamp = "2026-11-20T00:00:00.123456789Z";
const cursor = Buffer.from(stamp + "|" + id).toString("base64url");
const older = { fundingId: "funding-older", amountYer: "9007199254740993", postedAt: "2026-11-20T00:00:00.123456788Z" };
const page = items => ({ actorId: "customer-one", currency: "YER", items, hasMore: false, nextCursor: null });

test("an immutable funding identity cannot reappear beyond its own keyset boundary", () => {
  assert.deepEqual(parseCustomerFundingHistory(page([older]), cursor), page([older]));
  assert.throws(() => parseCustomerFundingHistory(page([{ ...older, fundingId: id }]), cursor), { status: 502 });
  assert.throws(() => parseCustomerFundingHistory(page([older, { ...older, fundingId: id, postedAt: "2026-11-19T00:00:00Z" }]), cursor), { status: 502 });
  assert.deepEqual(parseCustomerFundingHistory(page([]), cursor), page([]));
});

test("canonical Go cursor precision and ASCII key order survive all fractional widths", () => {
  for (const fraction of ["", ".1", ".12", ".123", ".1234", ".12345", ".123456", ".1234567", ".12345678", ".123456789"]) {
    const postedAt = "2026-11-20T00:00:00" + fraction + "Z";
    const items = Array.from({ length: 10 }, (_, index) => ({ fundingId: "funding-" + (19-index), amountYer: "1", postedAt }));
    const nextCursor = Buffer.from(postedAt + "|" + items.at(-1).fundingId).toString("base64url");
    const current = { ...page(items), hasMore: true, nextCursor };
    assert.deepEqual(parseCustomerFundingHistory(current), current);
    assert.deepEqual(parseCustomerFundingHistory(page([{ ...items.at(-1), fundingId: "funding-09" }]), nextCursor), page([{ ...items.at(-1), fundingId: "funding-09" }]));
  }
});

test("individual funding is positive int64 decimal text while aggregate balances may exceed int64", () => {
  for (const amountYer of ["1", "9007199254740993", "9223372036854775807"]) {
    const record = { ...older, amountYer };
    assert.deepEqual(parseCustomerFundingHistory(page([record])), page([record]));
  }
  for (const amountYer of ["0", "9223372036854775808", "9".repeat(38), "01", "-1", "+1", "1e3", "1.0", "1\n", 1]) {
    assert.throws(() => parseCustomerFundingHistory(page([{ ...older, amountYer }])), { status: 502 });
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
