import { type BrowserIdentitySession, isIdentityActorId } from "@bthwani/identity";
import { createBrowserFinancialAccess } from "./browser-financial-access.ts";
import { WltReadError } from "./errors.ts";
import { fundingIdValid } from "./financial-domain.ts";
import { decodeFundingHistoryCursor } from "./funding-cursor.ts";
import { type FundingHistory, parseFundingHistory } from "./funding-history.ts";
import { wltOperations } from "./generated/wlt-operations.ts";
import { type CustomerOrderPaymentReadback, parseCustomerOrderPaymentReadback } from "./order-payment-readback.ts";
import { financialRoleAdmitted } from "./request-admission.ts";
import { readBrowserOwner, readOwner } from "./transport.ts";
import { type CaptainPersonalFundingBalance, type CustomerWalletBalance, parseCaptainPersonalFundingBalance, parseCustomerWalletBalance } from "./wallet-balance.ts";

type WalletResult = {
  getCurrentCustomerWalletBalance: CustomerWalletBalance;
  getCurrentCaptainPersonalFundingBalance: CaptainPersonalFundingBalance;
  listCurrentCustomerWalletTransactions: FundingHistory;
  listCurrentCaptainPersonalFundingTransactions: FundingHistory;
  getCurrentCustomerOrderPaymentAllocation: CustomerOrderPaymentReadback;
};
type WalletOperation = keyof WalletResult;

// The operation binds both the contract path and the original financial
// response parser. Neither platform may choose a different interpretation.
const parsers: { [K in WalletOperation]: (value: unknown, actor: string, resource?: string) => WalletResult[K] } = {
  getCurrentCustomerWalletBalance: parseCustomerWalletBalance,
  getCurrentCaptainPersonalFundingBalance: parseCaptainPersonalFundingBalance,
  listCurrentCustomerWalletTransactions: (value, _actor, cursor) => parseFundingHistory(value, cursor),
  listCurrentCaptainPersonalFundingTransactions: (value, _actor, cursor) => parseFundingHistory(value, cursor),
  getCurrentCustomerOrderPaymentAllocation: (value, actor, checkout) => parseCustomerOrderPaymentReadback(value, actor, checkout ?? ""),
};

function prepareRead<K extends WalletOperation>(operation: K, actor: string, resource?: string) {
  if (!isIdentityActorId(actor)) throw new WltReadError(400);
  const { method, path: template } = wltOperations[operation];
  let path: string = template;
  let cursor: string | undefined;
  if (operation === "getCurrentCustomerOrderPaymentAllocation") {
    if (!fundingIdValid(resource)) throw new WltReadError(400);
    path = template.replace("{checkoutID}", resource);
  } else if (operation === "listCurrentCustomerWalletTransactions" || operation === "listCurrentCaptainPersonalFundingTransactions") {
    if (resource !== undefined) decodeFundingHistoryCursor(resource, 400);
    cursor = resource;
  }
  return { method, path, cursor, parse(value: unknown): WalletResult[K] {
    const admitted = parsers[operation](value, actor, resource);
    if (admitted.actorId !== actor) throw new WltReadError(502);
    return admitted;
  } };
}

async function readNative<K extends WalletOperation>(operation: K, origin: string, bearer: string, actor: string,
  signal: AbortSignal, resource?: string): Promise<WalletResult[K]> {
  const { method, path, cursor, parse } = prepareRead(operation, actor, resource);
  return parse(await readOwner(origin, bearer, method, path, signal, cursor));
}

export function readCurrentCustomerWallet(origin: string, bearer: string, actor: string, signal: AbortSignal) {
  return readNative("getCurrentCustomerWalletBalance", origin, bearer, actor, signal);
}
export function readCurrentCaptainPersonalFunding(origin: string, bearer: string, actor: string, signal: AbortSignal) {
  return readNative("getCurrentCaptainPersonalFundingBalance", origin, bearer, actor, signal);
}
export function readCurrentCustomerWalletTransactions(origin: string, bearer: string, actor: string, signal: AbortSignal, cursor?: string) {
  return readNative("listCurrentCustomerWalletTransactions", origin, bearer, actor, signal, cursor);
}
export function readCurrentCaptainPersonalFundingTransactions(origin: string, bearer: string, actor: string, signal: AbortSignal, cursor?: string) {
  return readNative("listCurrentCaptainPersonalFundingTransactions", origin, bearer, actor, signal, cursor);
}
export function readCurrentCustomerOrderPaymentAllocation(origin: string, bearer: string, actor: string, checkout: string, signal: AbortSignal) {
  return readNative("getCurrentCustomerOrderPaymentAllocation", origin, bearer, actor, signal, checkout);
}

/** Same durable Identity family; no financial token storage or app relay.
 * Native and browser consume the same scoped financial read contract. */
export function createBrowserWallet(identityOrigin: string, wltOrigin: string, session: BrowserIdentitySession) {
  const access = createBrowserFinancialAccess(identityOrigin, wltOrigin, session, ["customer", "captain"]);
  const { actorId, role } = access.session;
  const execute = access.execute;

  function read<K extends WalletOperation>(operation: K, signal: AbortSignal, resource?: string) {
    if (!financialRoleAdmitted(operation, role)) throw new WltReadError(403);
    const { path, cursor, parse } = prepareRead(operation, actorId, resource);
    return execute(operation, signal, async (grant, lifetime, dispatch) =>
      parse(await readBrowserOwner(wltOrigin, grant, role, path, lifetime, cursor, dispatch)));
  }
  return {
    customerBalance: (signal: AbortSignal) => read("getCurrentCustomerWalletBalance", signal),
    captainFunding: (signal: AbortSignal) => read("getCurrentCaptainPersonalFundingBalance", signal),
    history: (signal: AbortSignal, cursor?: string) => read(role === "customer"
      ? "listCurrentCustomerWalletTransactions" : "listCurrentCaptainPersonalFundingTransactions", signal, cursor),
    customerAllocation: (signal: AbortSignal, checkoutId: string) => read("getCurrentCustomerOrderPaymentAllocation", signal, checkoutId),
  };
}
