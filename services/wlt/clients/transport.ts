import { captureJsonRecord, decodeHTTPText, discardResponse, HttpBodyError, parseJSONDocument, readBoundedBody } from "@bthwani/http-json";
import { type BrowserIdentitySession, createBrowserIdentitySession, createIdentityExpiryClock, IdentityClientError, identitySessionExpiryMilliseconds, parseBrowserIdentitySession } from "@bthwani/identity";
import { WltReadError } from "./errors.ts";
import { admitRequest, browserWalletOriginAdmitted, type FinancialOperation, financialRoleAdmitted } from "./request-admission.ts";

const readBudgetMs = 12_000;

// These are the common WLT owner rejection codes, as emitted by the Go
// failure boundary and declared in the owner Error schemas. A status alone
// is never authenticated rejection evidence.
export function commonOwnerRejectionCode(status: number): string | undefined {
  switch (status) {
    case 400: return "INVALID_REQUEST";
    case 401: return "UNAUTHORIZED";
    case 403: return "FORBIDDEN";
    default: return undefined;
  }
}
const readStatuses = [200, 400, 401, 403] as const;
const commandStatuses = [...readStatuses, 409] as const;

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
  const expiryNow = createIdentityExpiryClock();
  const identity = createBrowserIdentitySession(identityOrigin, role);

  async function execute<T>(operation: FinancialOperation, caller: AbortSignal,
    exchange: (grant: string, signal: AbortSignal, dispatch: () => void) => Promise<T>, command?: FinancialCommandBoundary): Promise<{ value: T; expiresAt: number }> {
    const deadline = new AbortController();
    const cutoff = performance.now() + readBudgetMs;
    const signal = AbortSignal.any([caller, deadline.signal]);
    let timer: ReturnType<typeof setTimeout> | undefined;

    // One outer deadline bounds grant issuance, the owner exchange and
    // settlement. An observed grant can only shorten that original lifetime.
    // Use Identity's nondecreasing clock, never renew authority via a timer.
    function narrowDeadline(grantExpiry?: number): void {
      const now = expiryNow();
      const sessionRemaining = (expiry ?? -Infinity) - now;
      const grantRemaining = grantExpiry === undefined ? Infinity : grantExpiry - now;
      const budgetRemaining = cutoff - performance.now();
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
      if (performance.now() >= cutoff) deadline.abort();
      signal.throwIfAborted();
      const now = expiryNow();
      if (expiry === null || expiry <= now || (observedExpiry !== undefined && observedExpiry <= now)) {
        throw new IdentityClientError(401, "UNAUTHORIZED");
      }
      if (!identity.configured() || !browserWalletOriginAdmitted(origin, role) ||
          (grantExpiry !== undefined && grantExpiry <= now)) throw new WltReadError(503);
      return observedExpiry === undefined ? expiry : Math.min(expiry, observedExpiry);
    }

    function admit(grantExpiry?: number, observedExpiry?: number): number {
      current(grantExpiry, observedExpiry);
      if (!financialRoleAdmitted(operation, role)) throw new WltReadError(403);
      if (command && !command.admitted()) throw new WltReadError(403);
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
      if (performance.now() >= cutoff) deadline.abort();
    }
  }
  return Object.freeze({ session, execute });
}
// The shared parser owns wire syntax, Unicode and exact integer admission.
// WLT additionally requires an object; whole-YER amounts remain strings.
function admitDocument(text: string): unknown {
  const document = parseJSONDocument(text, "integer");
  if (!document || typeof document !== "object" || Array.isArray(document)) {
    throw new WltReadError(502);
  }
  return document;
}

// The one request lifetime includes dispatch, metadata, reader acquisition,
// every read and decoding. A queued timer alone cannot establish freshness.
type ExchangeLifetime = {
  signal: AbortSignal;
  expires: number;
  assertCurrent: () => void;
};

// Bind every financial reply to its admitted HTTP status and owner metadata.
// A 401 is definitive only in WLT's contracted bearer protection space.
function admitOwnerResponseHeaders(status: number, headers: Headers, statuses: readonly number[]): void {
  if (!statuses.includes(status) || headers.get("Cache-Control")?.toLowerCase() !== "no-store") {
    throw new WltReadError(503);
  }
  if (status === 401 && headers.get("WWW-Authenticate") !== 'Bearer realm="wlt"') {
    throw new WltReadError(502);
  }
}

async function consumeResponse(response: Response, limit: number, lifetime: ExchangeLifetime,
  statuses: readonly number[]): Promise<{ status: number; value: unknown }> {
  let status = 0;
  try {
    return await readBoundedBody(response, {
      mode: "json", maxBytes: limit, timeoutMs: readBudgetMs, expiresAt: lifetime.expires, signal: lifetime.signal,
      admitHeaders(headers) {
        // Capture the status once inside bounded body admission so a failing
        // native metadata accessor still releases the original body.
        status = response.status;
        admitOwnerResponseHeaders(status, headers, statuses);
      },
    }, bytes => ({ status, value: admitDocument(decodeHTTPText(bytes)) }));
  } catch (error) {
    lifetime.assertCurrent();
    if (error instanceof HttpBodyError) {
      if (error.kind === "cancelled" || error.kind === "deadline") throw new WltReadError(503);
      if (error.kind === "media" && !error.jsonMedia) throw new WltReadError(503);
    }
    throw error instanceof WltReadError ? error : new WltReadError(502);
  }
}

export async function readOwner(origin: string, bearer: string, method: "GET", path: string,
  signal: AbortSignal, cursor?: string): Promise<unknown> {
  if (method !== "GET") throw new WltReadError(503);
  return readAdmittedOwner(admitRequest(origin, bearer, "GET", path, cursor), signal);
}

export async function readBrowserOwner(origin: string, grant: string, role: "customer" | "captain" | "merchant" | "operator",
  path: string, signal: AbortSignal, cursor?: string, dispatch?: () => void): Promise<unknown> {
  return readAdmittedOwner(admitRequest(origin, grant, "GET", path, cursor, undefined, role), signal, dispatch);
}

async function readAdmittedOwner({ url, token, maxBytes }: ReturnType<typeof admitRequest>, signal: AbortSignal, dispatch?: () => void): Promise<unknown> {
  const { status, value } = await exchangeOwner(url, token, "GET", signal, maxBytes, readStatuses, undefined, dispatch);
  if (status === 200) return value;

  // All responses, including denials, pass the same bounded private JSON
  // admission. Only an exact owner envelope matching its HTTP status can
  // establish invalid input or revoked access; other replies stay unavailable.
  const code = commonOwnerRejectionCode(status);
  if (code !== undefined && captureJsonRecord(value, ["error"])?.error === code) {
    throw new WltReadError(status);
  }
  throw new WltReadError(502);
}

// Only generated authenticated development agreement commands are admitted.
// No command is retried by the transport; no activation is implied.
export async function requestIsolatedAgreementCommand(origin: string, bearer: string, path: string,
  body: string, signal: AbortSignal, browserRole?: "merchant" | "operator", dispatch?: () => void): Promise<{ status: number; value: unknown }> {
  const { url, token, maxBytes } = admitRequest(origin, bearer, "POST", path, undefined, body, browserRole);
  return exchangeOwner(url, token, "POST", signal, maxBytes, commandStatuses, body, dispatch);
}

async function exchangeOwner(url: URL, bearer: string, method: "GET" | "POST", signal: AbortSignal,
  maxBytes: number, statuses: readonly number[], body?: string, dispatch?: () => void): Promise<{ status: number; value: unknown }> {
  if (signal.aborted) throw new WltReadError(503);
  const expires = performance.now() + readBudgetMs;
  const controller = new AbortController();
  let rejectStop!: (error: WltReadError) => void;
  const stopped = new Promise<never>((_resolve, reject) => { rejectStop = reject; });
  const stop = () => {
    if (controller.signal.aborted) return;
    controller.abort();
    rejectStop(new WltReadError(503));
  };
  const current = () => !signal.aborted && !controller.signal.aborted && performance.now() < expires;
  const assertCurrent = () => {
    if (!current()) throw new WltReadError(503);
  };
  const lifetime: ExchangeLifetime = { signal: controller.signal, expires, assertCurrent };
  signal.addEventListener("abort", stop, { once: true });
  const deadline = setTimeout(stop, readBudgetMs);

  try {
    let response: Response;
    try {
      response = await Promise.race([Promise.resolve().then(async () => {
        assertCurrent();
        dispatch?.();
        const reply = await fetch(url, {
          method, signal: lifetime.signal, redirect: "error", credentials: "omit", cache: "no-store",
          headers: { Accept: "application/json", Authorization: "Bearer " + bearer,
            ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
          ...(body === undefined ? {} : { body }),
        });
        if (!current()) {
          discardResponse(reply);
          throw new WltReadError(503);
        }
        return reply;
      }), stopped]);
    } catch {
      throw new WltReadError(503);
    }
    const admitted = await consumeResponse(response, maxBytes, lifetime, statuses);
    assertCurrent();
    return admitted;
  } finally {
    clearTimeout(deadline);
    signal.removeEventListener("abort", stop);
    // Once elapsed or cancelled, stop the original native request even when
    // a ready microtask observed the deadline before the queued timer.
    if (!current() && !controller.signal.aborted) controller.abort();
  }
}
