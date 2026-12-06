import { createHttpDeadline } from "@bthwani/http-json";
import { type BrowserIdentitySession, createBrowserIdentitySession, IdentityClientError, identitySessionClock, identitySessionExpiryMilliseconds, parseBrowserIdentitySession } from "@bthwani/identity";
import { WltReadError } from "./errors.ts";
import { browserWalletOriginAdmitted, type FinancialOperation, financialRoleAdmitted } from "./request-admission.ts";
import { financialExchangeBudgetMs } from "./transport.ts";

type FinancialCommandBoundary = Readonly<{
  admitted: () => boolean;
  notSent: () => Error;
  unconfirmed: () => Error;
}>;

/** A single browser financial exchange owns admission, dispatch and settlement.
 * The caller's presentation callback is not authority and may synchronously
 * invalidate the operation. Recheck the same lifetime after it returns.
 * Never retry an already dispatched command or relabel unknown effects. */
export function createBrowserFinancialAccess(identityOrigin: string, origin: string,
  input: BrowserIdentitySession, roles: readonly BrowserIdentitySession["role"][]) {
  let session: BrowserIdentitySession;
  try { session = parseBrowserIdentitySession(input); }
  catch { throw new WltReadError(401); }
  const { actorId, familyId, sessionExpiresAt, role } = session;
  if (!roles.includes(role)) throw new WltReadError(401);
  const family = Object.freeze({ actorId, familyId });
  const expiry = identitySessionExpiryMilliseconds(sessionExpiresAt);
  const expiryNow = identitySessionClock(session);
  const identity = createBrowserIdentitySession(identityOrigin, role, session);

  async function execute<T>(operation: FinancialOperation, caller: AbortSignal,
    exchange: (grant: string, signal: AbortSignal, dispatch: () => void) => Promise<T>, command?: FinancialCommandBoundary): Promise<{ value: T; expiresAt: number }> {
    const deadline = new AbortController();
    const budget = createHttpDeadline(financialExchangeBudgetMs);
    const signal = AbortSignal.any([caller, deadline.signal]);
    let timer: ReturnType<typeof setTimeout> | undefined;

    // One outer deadline bounds grant issuance, the owner exchange and
    // settlement. An observed grant can only shorten that original lifetime.
    // Use Identity's nondecreasing clock, never renew authority via a timer.
    function narrowDeadline(grantExpiry?: number): void {
      const now = expiryNow();
      const sessionRemaining = (expiry ?? -Infinity) - now;
      const grantRemaining = grantExpiry === undefined ? Infinity : grantExpiry - now;
      const budgetRemaining = budget.remaining();
      const remaining = Math.min(sessionRemaining, grantRemaining, budgetRemaining);
      const reason = remaining === sessionRemaining
        ? new IdentityClientError(401, "UNAUTHORIZED")
        : remaining === grantRemaining ? new WltReadError(503) : undefined;
      clearTimeout(timer);
      if (remaining <= 0 || !Number.isFinite(remaining)) {
        deadline.abort(reason);
        signal.throwIfAborted();
      } else {
        timer = setTimeout(() => deadline.abort(reason), Math.ceil(remaining));
      }
    }

    function current(grantExpiry?: number, observedExpiry?: number): number {
      if (budget.remaining() <= 0) deadline.abort();
      signal.throwIfAborted();
      const now = expiryNow();
      if (expiry === null || expiry <= now || (observedExpiry !== undefined && observedExpiry <= now)) {
        throw new IdentityClientError(401, "UNAUTHORIZED");
      }
      if (!identity.configured() || !browserWalletOriginAdmitted(origin, role) ||
          (grantExpiry !== undefined && grantExpiry <= now)) throw new WltReadError(503);
      return observedExpiry === undefined ? expiry : Math.min(expiry, observedExpiry);
    }

    // One closed admission contract covers grant acquisition, dispatch and
    // settlement. Only literal true establishes the caller's current visit;
    // truthiness, promises and malformed callback results convey no admission.
    // The presentation check can itself invalidate the admitted lifetime.
    function admit(grantExpiry?: number, observedExpiry?: number): number {
      current(grantExpiry, observedExpiry);
      if (!financialRoleAdmitted(operation, role) || (command !== undefined && command.admitted() !== true)) {
        throw new WltReadError(403);
      }
      return current(grantExpiry, observedExpiry);
    }

    try {
      let authorization: Awaited<ReturnType<typeof identity.authorizeOwner>>;
      try {
        admit();
        narrowDeadline();
        authorization = await identity.authorizeOwner(signal, family, operation);
        admit(authorization.expiresAt);
        narrowDeadline(authorization.expiresAt);
      } catch (error) {
        if (command) throw command.notSent();
        throw error;
      }

      let dispatched = false;
      let result: { ok: true; value: T } | { ok: false; error: unknown };
      try {
        const value = await exchange(authorization.grant, signal, () => {
          if (dispatched) throw new WltReadError(503);
          admit(authorization.expiresAt);
          dispatched = true;
        });
        result = { ok: true, value };
      } catch (error) { result = { ok: false, error }; }
      if (!dispatched) {
        if (command) throw command.notSent();
        if (!result.ok) throw result.error;
        throw new WltReadError(503);
      }

      let expiresAt: number;
      try {
        current(authorization.expiresAt);
        const state = await identity.observe(signal, family);
        current(authorization.expiresAt);
        if (!state.enabled) throw new IdentityClientError(503, "OWNER_UNAVAILABLE");
        if (!state.session || state.renewalRequired) throw new IdentityClientError(401, "UNAUTHORIZED");
        const observedExpiry = identitySessionExpiryMilliseconds(state.session.sessionExpiresAt);
        if (observedExpiry === null) throw new WltReadError(503);
        expiresAt = admit(authorization.expiresAt, observedExpiry);
      } catch (error) {
        if (command) throw command.unconfirmed();
        throw error;
      }
      if (!result.ok) throw result.error;
      return { value: result.value, expiresAt };
    } finally {
      clearTimeout(timer);
      if (budget.remaining() <= 0) deadline.abort();
    }
  }
  return Object.freeze({ session, execute });
}
