import type { CustomerWalletBalance } from "@bthwani/wlt";
import { formatExactYer } from "../../components/format-exact-yer.ts";

// Display only; WLT validates the exact posted and available amounts.
export function walletDisplayAmounts(balance: CustomerWalletBalance) {
  return {
    posted: formatExactYer(balance.balanceYer),
    available: formatExactYer(balance.availableYer),
    reserved: formatExactYer(BigInt(balance.balanceYer) - BigInt(balance.availableYer)),
  };
}
