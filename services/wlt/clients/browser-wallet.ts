import { type BrowserIdentitySession, createBrowserIdentitySession, identitySessionExpiryMilliseconds, isIdentityActorId } from "@bthwani/identity";
import { WltReadError } from "./errors.ts";
import { decodeCursor, parseFundingHistory } from "./funding-history.ts";
import { wltOperations } from "./generated/wlt-operations.ts";
import { parseCustomerOrderPaymentReadback } from "./order-payment-readback.ts";
import { browserWalletOriginAdmitted, readBrowserOwner } from "./transport.ts";
import { fundingIdValid } from "./validation.ts";
import { parseCaptainPersonalFundingBalance, parseCustomerWalletBalance } from "./wallet-balance.ts";

type FinanceRead = "getCurrentCustomerWalletBalance" | "listCurrentCustomerWalletTransactions" |
  "getCurrentCustomerOrderPaymentAllocation" | "getCurrentCaptainPersonalFundingBalance" |
  "listCurrentCaptainPersonalFundingTransactions";

/** Same durable Identity family; no financial token storage or app relay.
 * Reuse the original WLT exchange, envelope, amount and history validators. */
export function createBrowserWallet(identityOrigin: string, wltOrigin: string, session: BrowserIdentitySession) {
  const { actorId, role, familyId, sessionExpiresAt } = session;
  if (!isIdentityActorId(actorId) || (role !== "customer" && role !== "captain")) throw new WltReadError(401);
  const admittedRole: "customer" | "captain" = role;
  const family = Object.freeze({ actorId, familyId });
  const expiry = identitySessionExpiryMilliseconds(sessionExpiresAt);
  const identity = createBrowserIdentitySession(identityOrigin, role);

  async function read<T extends { actorId: string }>(signal: AbortSignal, operation: FinanceRead,
    path: string, parse: (value: unknown) => T, cursor?: string) {
    signal.throwIfAborted();
    if (expiry === null || expiry <= Date.now()) throw new WltReadError(401);
    if (!browserWalletOriginAdmitted(wltOrigin, admittedRole) || !identity.configured()) throw new WltReadError(503);
    const { grant, expiresAt: grantExpiry } = await identity.authorizeOwner(signal, family, operation);
    signal.throwIfAborted();
    let value: T | undefined;
    let failure: unknown;
    try {
      value = parse(await readBrowserOwner(wltOrigin, grant, admittedRole, path, signal, cursor));
    } catch (error) { failure = error; }
    signal.throwIfAborted();
    const current = await identity.observe(signal, family);
    signal.throwIfAborted();
    if (!current.enabled) throw new WltReadError(503);
    if (!current.session) throw new WltReadError(401);
    const currentExpiry = identitySessionExpiryMilliseconds(current.session.sessionExpiresAt);
    if (currentExpiry === null || grantExpiry <= Date.now()) throw new WltReadError(503);
    const expiresAt = Math.min(expiry, currentExpiry);
    if (expiresAt <= Date.now()) throw new WltReadError(401);
    if (!value) throw failure;
    if (value.actorId !== actorId) throw new WltReadError(502);
    return { value, expiresAt };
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
      if (cursor !== undefined) decodeCursor(cursor, 400);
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
