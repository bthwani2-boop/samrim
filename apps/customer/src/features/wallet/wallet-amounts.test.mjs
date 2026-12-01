import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCustomerWalletBalance } from "@bthwani/wlt";
import { walletDisplayAmounts } from "./wallet-amounts.ts";

test("wallet presentation preserves exact posted, available and reserved YER", () => {
  for (const [posted, available] of [
    ["0", "0"], ["100", "100"], ["100", "0"],
    ["9007199254740993", "9007199254740992"], ["9".repeat(38), "1"],
  ]) {
    const owner = parseCustomerWalletBalance({ actorId: "wallet-test", currency: "YER", balanceYer: posted, availableYer: available });
    assert.deepEqual(walletDisplayAmounts(owner), {
      posted: BigInt(posted).toLocaleString("ar-YE"),
      available: BigInt(available).toLocaleString("ar-YE"),
      reserved: (BigInt(posted) - BigInt(available)).toLocaleString("ar-YE"),
    });
  }
});

test("impossible owner amounts are rejected before presentation", () => {
  for (const [posted, available] of [["5", "6"], ["5", "-1"], ["01", "0"], ["9".repeat(39), "0"]]) {
    assert.throws(() => parseCustomerWalletBalance({
      actorId: "wallet-test", currency: "YER", balanceYer: posted, availableYer: available,
    }));
  }
});
