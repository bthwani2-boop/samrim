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
type Result<T> = { ok: true; value: T } | { ok: false; error: unknown };
type Completion<T> = { settled: true; result: Result<T> } | { settled: false; error: unknown };

/** The financial browser boundary owns one grant, dispatch and settlement
 * observation. The original Identity clock and monotonic request budget
 * survive every stage, including timer retirement. */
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
    exchange: (grant: string, signal: AbortSignal, dispatch: () => void) => Promise<T>,
    command?: FinancialCommandBoundary): Promise<Readonly<{ value: T; expiresAt: number }>> {
    const budget = createHttpDeadline(financialExchangeBudgetMs);
    const deadline = new AbortController();
    const signal = AbortSignal.any([caller, deadline.signal]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let grantExpiry: number | undefined;
    let observedExpiry: number | undefined;
    // Dispatch permission is ephemeral; the dispatch fact survives retirement.
    let dispatchOpen = false;
    let dispatched = false;

    function assertBudget() {
      if (budget.remaining() <= 0) deadline.abort();
      signal.throwIfAborted();
    }
    function current(): number {
      assertBudget();
      if (!identity.configured() || !browserWalletOriginAdmitted(origin, role)) throw new WltReadError(503);
      const now = expiryNow();
      if (expiry === null || !Number.isFinite(now) || expiry <= now ||
          (observedExpiry !== undefined && observedExpiry <= now)) {
        throw new IdentityClientError(401, "UNAUTHORIZED");
      }
      if (grantExpiry !== undefined && grantExpiry <= now) throw new WltReadError(503);
      assertBudget();
      return observedExpiry === undefined ? expiry : Math.min(expiry, observedExpiry);
    }
    function admit(): number {
      current();
      if (!financialRoleAdmitted(operation, role) ||
          (command !== undefined && command.admitted() !== true)) throw new WltReadError(403);
      return current();
    }
    function retireTimer() {
      const previous = timer;
      timer = undefined;
      clearTimeout(previous);
    }
    function arm() {
      retireTimer();
      current();
      const now = expiryNow();
      const sessionRemaining = (expiry ?? -Infinity) - now;
      const grantRemaining = grantExpiry === undefined ? Infinity : grantExpiry - now;
      const remaining = Math.min(sessionRemaining, grantRemaining, budget.remaining());
      const reason = remaining === sessionRemaining ? new IdentityClientError(401, "UNAUTHORIZED")
        : remaining === grantRemaining ? new WltReadError(503) : undefined;
      if (remaining <= 0 || !Number.isFinite(remaining)) {
        deadline.abort(reason);
        signal.throwIfAborted();
      }
      timer = setTimeout(() => deadline.abort(reason), Math.ceil(remaining));
      current();
    }

    async function observeOwner(): Promise<Completion<T>> {
      let authorization: Awaited<ReturnType<typeof identity.authorizeOwner>>;
      try {
        admit();
        arm();
        authorization = await identity.authorizeOwner(signal, family, operation);
        grantExpiry = authorization.expiresAt;
        admit();
        arm();
      } catch (error) {
        return { settled: false, error: command ? command.notSent() : error };
      }

      let result: Result<T>;
      dispatchOpen = true;
      try {
        const value = await exchange(authorization.grant, signal, () => {
          if (!dispatchOpen) throw new WltReadError(503);
          // Retire the one-shot capability before calling external code.
          dispatchOpen = false;
          admit();
          dispatched = true;
        });
        result = { ok: true, value };
      } catch (error) {
        result = { ok: false, error };
      } finally {
        dispatchOpen = false;
      }
      if (!dispatched) {
        return { settled: false, error: command ? command.notSent()
          : result.ok ? new WltReadError(503) : result.error };
      }

      try {
        current();
        const state = await identity.observe(signal, family);
        current();
        if (!state.enabled) throw new IdentityClientError(503, "OWNER_UNAVAILABLE");
        if (!state.session || state.renewalRequired) throw new IdentityClientError(401, "UNAUTHORIZED");
        const observed = identitySessionExpiryMilliseconds(state.session.sessionExpiresAt);
        if (observed === null) throw new WltReadError(503);
        observedExpiry = observed;
        admit();
        return { settled: true, result };
      } catch (error) {
        return { settled: false, error: command ? command.unconfirmed() : error };
      }
    }

    let completion: Completion<T>;
    try {
      completion = await observeOwner();
    } finally {
      dispatchOpen = false;
      retireTimer();
    }

    // A successful owner observation only makes settlement eligible. The
    // final admission after cleanup governs receipts AND owner refusals.
    // Preserve an already failed admission rather than replay its callback.
    if (!completion.settled) {
      if (dispatched) {
        try { current(); }
        catch (error) { throw command ? command.unconfirmed() : error; }
      }
      throw completion.error;
    }
    let expiresAt: number;
    try { expiresAt = admit(); }
    catch (error) { throw command ? command.unconfirmed() : error; }
    if (!completion.result.ok) throw completion.result.error;
    return Object.freeze({ value: completion.result.value, expiresAt });
  }

  return Object.freeze({ session, execute });
}
