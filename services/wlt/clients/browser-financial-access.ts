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
    let dispatched = false;
    let grantExpiry: number | undefined;
    let observedExpiry: number | undefined;

    // The original deadline bounds authorization, dispatch and settlement.
    // A grant can only shorten the lifetime.
    function narrowDeadline(): void {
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

    function current(): number {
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

    // Presentation cannot confer authority. It may revoke the initiating
    // visit, including synchronously during the admission callback.
    function admit(): number {
      current();
      if (!financialRoleAdmitted(operation, role) || (command !== undefined && command.admitted() !== true)) {
        throw new WltReadError(403);
      }
      return current();
    }

    type Receipt = { value: T; expiresAt: number };
    let outcome: { ok: true; receipt: Receipt } | { ok: false; error: unknown };
    try {
      let authorization: Awaited<ReturnType<typeof identity.authorizeOwner>>;
      try {
        admit();
        narrowDeadline();
        authorization = await identity.authorizeOwner(signal, family, operation);
        grantExpiry = authorization.expiresAt;
        admit();
        narrowDeadline();
      } catch (error) {
        if (command) throw command.notSent();
        throw error;
      }

      let result: { ok: true; value: T } | { ok: false; error: unknown };
      try {
        const value = await exchange(authorization.grant, signal, () => {
          if (dispatched) throw new WltReadError(503);
          admit();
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
        current();
        const state = await identity.observe(signal, family);
        current();
        if (!state.enabled) throw new IdentityClientError(503, "OWNER_UNAVAILABLE");
        if (!state.session || state.renewalRequired) throw new IdentityClientError(401, "UNAUTHORIZED");
        const observed = identitySessionExpiryMilliseconds(state.session.sessionExpiresAt);
        if (observed === null) throw new WltReadError(503);
        observedExpiry = observed;
        expiresAt = admit();
      } catch (error) {
        if (command) throw command.unconfirmed();
        throw error;
      }
      if (!result.ok) throw result.error;
      outcome = { ok: true, receipt: { value: result.value, expiresAt } };
    } catch (error) {
      outcome = { ok: false, error };
    } finally {
      clearTimeout(timer);
    }

    // Once dispatched, neither a receipt nor an owner rejection is final
    // until the original authorization and budget survive cleanup.
    if (dispatched) {
      try { current(); }
      catch (error) {
        if (command) throw command.unconfirmed();
        throw error;
      }
    } else if (budget.remaining() <= 0) {
      deadline.abort();
    }
    if (!outcome.ok) throw outcome.error;
    return outcome.receipt;
  }

  return Object.freeze({ session, execute });
}
