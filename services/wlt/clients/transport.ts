import { isPublicId } from "@bthwani/dsh";
import { decodeHTTPText, discardResponse, HttpBodyError, parseJSONDocument, readBoundedBody } from "@bthwani/http-json";
import { type BrowserIdentitySession, createBrowserIdentitySession, createIdentityExpiryClock, IdentityClientError, identitySessionExpiryMilliseconds, isIdentityActorId, isIdentityCredential } from "@bthwani/identity";
import { WltReadError } from "./errors.ts";
import { wltOperations } from "./generated/wlt-operations.ts";
import { exactRecord, fundingIdValid, isolatedWltAddress } from "./validation.ts";

const readBudgetMs = 12_000;

type OwnerMode = "read" | "merchant-command" | "finance-command";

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

// The shared connection admission is evaluated on primitive values only.
// Construct the URL once from the admitted origin; no caller-supplied object
// can be coerced again after validation or while serializing Authorization.
function admitOwnerConnection(origin: unknown, bearer: unknown, mode: OwnerMode) {
  const address = isolatedWltAddress(origin);
  if (typeof origin !== "string" || !address ||
      (mode === "finance-command" && address.host !== "127.0.0.1")) {
    throw new WltReadError(503);
  }
  if (!isIdentityCredential(bearer)) throw new WltReadError(401);
  return { root: new URL(origin), token: bearer };
}

/** One operation-specific admission boundary shared by pre-dispatch validation
 * and wire exchange. Only Merchant consent can use the configured Android
 * emulator host loopback. Finance remains a host-side command. */
export function admitAgreementCommandConnection(origin: unknown, bearer: unknown, path: unknown) {
  if (typeof path !== "string") throw new WltReadError(503);
  const store = path.split("/")[4];
  if (!isPublicId(store)) throw new WltReadError(503);
  if (path === wltOperations.recordIsolatedMerchantAgreementDecision.path.replace("{storeID}", store)) {
    return admitOwnerConnection(origin, bearer, "merchant-command");
  }
  if (path === wltOperations.recordIsolatedFinanceAgreementDecision.path.replace("{storeID}", store) ||
      path === wltOperations.recordIsolatedFinanceAgreementProposal.path.replace("{storeID}", store)) {
    return admitOwnerConnection(origin, bearer, "finance-command");
  }
  throw new WltReadError(503);
}

function browserWalletOriginAdmitted(origin: unknown, role: "customer" | "captain" | "merchant" | "operator"): boolean {
  if (role !== "customer" && role !== "captain" && role !== "merchant" && role !== "operator") return false;
  function isolated(value: unknown, host: string): boolean {
    if (typeof value !== "string") return false;
    try {
      const url = new URL(value);
      return value === url.origin && url.protocol === "http:" && url.hostname === host &&
        /^[1-9][0-9]{0,4}$/.test(url.port) && Number(url.port) <= 65535;
    } catch { return false; }
  }
  const caller = role === "operator" ? globalThis.location?.origin === "http://localhost:13000"
    : isolated(globalThis.location?.origin, role + ".bthwani.localhost");
  return caller && isolated(origin, "wlt.bthwani.localhost");
}

type FinancialOperation = Exclude<keyof typeof wltOperations, "getWltDevelopmentHealth">;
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
  session: BrowserIdentitySession, role: BrowserIdentitySession["role"]) {
  const { actorId, familyId, sessionExpiresAt } = session;
  if (!isIdentityActorId(actorId) || session.role !== role) throw new WltReadError(401);
  const family = Object.freeze({ actorId, familyId });
  const expiry = identitySessionExpiryMilliseconds(sessionExpiresAt);
  const expiryNow = createIdentityExpiryClock();
  const identity = createBrowserIdentitySession(identityOrigin, role);

  return async function execute<T>(operation: FinancialOperation, caller: AbortSignal,
    exchange: (grant: string, signal: AbortSignal, dispatch: () => void) => Promise<T>, command?: FinancialCommandBoundary): Promise<{ value: T; expiresAt: number }> {
    const deadline = new AbortController();
    const cutoff = performance.now() + readBudgetMs;
    const signal = AbortSignal.any([caller, deadline.signal]);
    const timer = setTimeout(() => deadline.abort(), readBudgetMs);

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
      if (command && !command.admitted()) throw new WltReadError(403);
      return current(grantExpiry, observedExpiry);
    }

    try {
      let authorization: Awaited<ReturnType<typeof identity.authorizeOwner>>;
      try {
        admit();
        authorization = await identity.authorizeOwner(signal, family, operation);
        admit(authorization.expiresAt);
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
  };
}
function admitBrowserConnection(origin: unknown, grant: unknown, method: "GET" | "POST", path: string, role: "customer" | "captain" | "merchant" | "operator") {
  if (typeof origin !== "string" || !browserWalletOriginAdmitted(origin, role)) throw new WltReadError(503);
  const checkout = path.split("/").at(-1);
  const customer = path === wltOperations.getCurrentCustomerWalletBalance.path ||
    path === wltOperations.listCurrentCustomerWalletTransactions.path ||
    (fundingIdValid(checkout) && path === wltOperations.getCurrentCustomerOrderPaymentAllocation.path.replace("{checkoutID}", checkout));
  const captain = path === wltOperations.getCurrentCaptainPersonalFundingBalance.path ||
    path === wltOperations.listCurrentCaptainPersonalFundingTransactions.path;
  const store = path.split("/")[4];
  const merchant = isPublicId(store) && (method === "GET"
    ? path === wltOperations.getOwnedMerchantCommercialAgreementReview.path.replace("{storeID}", store)
    : path === wltOperations.recordIsolatedMerchantAgreementDecision.path.replace("{storeID}", store));
  const finance = isPublicId(store) && (method === "GET"
    ? path === wltOperations.getOperatorCommercialAgreementReview.path.replace("{storeID}", store)
    : path === wltOperations.recordIsolatedFinanceAgreementProposal.path.replace("{storeID}", store) ||
      path === wltOperations.recordIsolatedFinanceAgreementDecision.path.replace("{storeID}", store));
  const admitted = role === "operator" ? finance : role === "merchant" ? merchant
    : method === "GET" && (role === "customer" ? customer : captain);
  if (!admitted) throw new WltReadError(403);
  if (typeof grant !== "string" || grant.length !== 91 || !/^[A-Za-z0-9_-]{90}[AEIMQUYcgkosw048]$/.test(grant)) throw new WltReadError(401);
  return { root: new URL(origin), token: grant };
}

function admitRequest(origin: unknown, bearer: unknown, method: "GET" | "POST", path: unknown,
  cursor?: string, body?: string, browserRole?: "customer" | "captain" | "merchant" | "operator") {
  if (typeof path !== "string" || (method !== "GET" && method !== "POST")) throw new WltReadError(503);
  const { root, token } = browserRole !== undefined
    ? admitBrowserConnection(origin, bearer, method, path, browserRole)
    : method === "POST" ? admitAgreementCommandConnection(origin, bearer, path)
    : admitOwnerConnection(origin, bearer, "read");
  const parts = path.split("/");
  const history = path === wltOperations.listCurrentCustomerWalletTransactions.path ||
    path === wltOperations.listCurrentCaptainPersonalFundingTransactions.path;
  const checkout = parts.at(-1);
  const readStore = parts.at(-2);

  if (method === "GET") {
    const allocation = fundingIdValid(checkout) &&
      path === wltOperations.getCurrentCustomerOrderPaymentAllocation.path.replace("{checkoutID}", checkout);
    const agreement = isPublicId(readStore) &&
      (path === wltOperations.getOperatorCommercialAgreementReview.path.replace("{storeID}", readStore) ||
       path === wltOperations.getOwnedMerchantCommercialAgreementReview.path.replace("{storeID}", readStore));
    if (!history && path !== wltOperations.getCurrentCustomerWalletBalance.path &&
        path !== wltOperations.getCurrentCaptainPersonalFundingBalance.path && !allocation && !agreement) {
      throw new WltReadError(503);
    }
  } else {

    if (typeof body !== "string" || body.length === 0) throw new WltReadError(400);
  }
  const url = new URL(path, root);
  if (url.origin !== root.origin) throw new WltReadError(503);
  if (cursor !== undefined) {
    if (method !== "GET" || !history || typeof cursor !== "string" || !/^[A-Za-z0-9_-]{20,240}$/.test(cursor)) {
      throw new WltReadError(400);
    }
    url.searchParams.set("cursor", cursor);
  }
  return { url, token, maxBytes: method === "GET" && history ? 8192 : 4096 };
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
  if (code !== undefined && exactRecord(value, ["error"]).error === code) {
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
