import type { BrowserIdentitySession } from "@bthwani/identity";
import { createBrowserFinancialAccess } from "./browser-financial-access.ts";
import { WltReadError } from "./errors.ts";
import { fundingIdValid } from "./financial-domain.ts";
import { decodeFundingHistoryCursor } from "./funding-cursor.ts";
import { parseFundingHistory } from "./funding-history.ts";
import { wltOperations } from "./generated/wlt-operations.ts";
import { parseCustomerOrderPaymentReadback } from "./order-payment-readback.ts";
import { readBrowserOwner } from "./transport.ts";
import { parseCaptainPersonalFundingBalance, parseCustomerWalletBalance } from "./wallet-balance.ts";

type FinanceRead = "getCurrentCustomerWalletBalance" | "listCurrentCustomerWalletTransactions" |
  "getCurrentCustomerOrderPaymentAllocation" | "getCurrentCaptainPersonalFundingBalance" |
  "listCurrentCaptainPersonalFundingTransactions";

/** Same durable Identity family; no financial token storage or app relay.
 * Reuse the original WLT exchange, envelope, amount and history validators. */
export function createBrowserWallet(identityOrigin: string, wltOrigin: string, session: BrowserIdentitySession) {
  const access = createBrowserFinancialAccess(identityOrigin, wltOrigin, session, ["customer", "captain"]);
  const { actorId, role } = access.session;
  const execute = access.execute;

  function read<T extends { actorId: string }>(signal: AbortSignal, operation: FinanceRead,
    path: string, parse: (value: unknown) => T, cursor?: string) {
    return execute(operation, signal, async (grant, lifetime, dispatch) => {
      const value = parse(await readBrowserOwner(wltOrigin, grant, role, path, lifetime, cursor, dispatch));
      if (value.actorId !== actorId) throw new WltReadError(502);
      return value;
    });
  }
  function requireRole(expected: "customer" | "captain") {
    if (role !== expected) throw new WltReadError(403);
  }
  return {
    customerBalance(signal: AbortSignal) {
      requireRole("customer");
      const id = "getCurrentCustomerWalletBalance";
      return read(signal, id, wltOperations[id].path, parseCustomerWalletBalance);
    },
    captainFunding(signal: AbortSignal) {
      requireRole("captain");
      const id = "getCurrentCaptainPersonalFundingBalance";
      return read(signal, id, wltOperations[id].path, parseCaptainPersonalFundingBalance);
    },
    history(signal: AbortSignal, cursor?: string) {
      if (cursor !== undefined) decodeFundingHistoryCursor(cursor, 400);
      const id = role === "customer" ? "listCurrentCustomerWalletTransactions" : "listCurrentCaptainPersonalFundingTransactions";
      return read(signal, id, wltOperations[id].path, value => parseFundingHistory(value, cursor), cursor);
    },
    customerAllocation(signal: AbortSignal, checkoutId: string) {
      requireRole("customer");
      if (!fundingIdValid(checkoutId)) throw new WltReadError(400);
      const id = "getCurrentCustomerOrderPaymentAllocation";
      return read(signal, id, wltOperations[id].path.replace("{checkoutID}", checkoutId),
        value => parseCustomerOrderPaymentReadback(value, actorId, checkoutId));
    },
  };
}
