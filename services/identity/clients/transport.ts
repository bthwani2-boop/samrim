import { decodeHTTPText, discardResponse, parseJSONDocument, readBoundedBody } from "@bthwani/http-json";
import { identityOperations } from "./generated/identity-operations.ts";
import type { IssuedRoleSession, VerifiedIdentitySession } from "./types.ts";

export class IdentityClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterSeconds?: number;

  constructor(status: number, code: string, retryAfter?: string | null) {
    super(code);
    this.name = "IdentityClientError";
    this.status = status;
    this.code = code;
    if (status === 429 && code === "PHONE_CHALLENGE_LIMIT" &&
        typeof retryAfter === "string" && /^[1-9][0-9]{0,2}$/.test(retryAfter) && Number(retryAfter) <= 900) {
      this.retryAfterSeconds = Number(retryAfter);
    }
  }
}

type Method = "GET" | "POST" | "PATCH" | "DELETE";
type Payload = Record<string, string | number>;
type Representation = "json" | "empty";
type RequestScope = Readonly<{
  signal: AbortSignal;
  caller: AbortSignal | undefined;
  mutation: boolean;
  expires: number;
}>;

const credential = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
export function isIdentityCredential(value: unknown): value is string {
  return typeof value === "string" && value.length === 43 && credential.test(value);
}
const responseByteLimit = 16_384;
const responseBodyBudget = 5_000;
/** A definitive refusal must match the owner operation, status and exact Error envelope. */
function confirmedOwnerError(path: string, method: Method, status: number, value: unknown): string | undefined {
  const failure = record(value);
  if (!failure || !exactKeys(failure, ["error"]) || typeof failure.error !== "string") return undefined;
  const code = failure.error;
  const ops = identityOperations;
  const phoneIssue = path === ops.issueCustomerPhoneChallenge.path;
  const merchantAdmit = path === ops.admitVerifiedCurrentCustomerAsMerchant.path;
  const merchantResume = path === ops.resumeVerifiedCurrentCustomerMerchantSession.path;
  const captainAdmit = path === ops.admitVerifiedCustomerAsApprovedCaptain.path;
  const captainResume = path === ops.resumeApprovedCaptainRoleSession.path;
  const operatorAccess = /^\/v1\/operators\/[A-Za-z0-9_-]+\/permissions(?:\/[A-Za-z0-9_-]+)?$/.test(path);

  switch (status) {
    case 400: return code === "INVALID_REQUEST" ? code : undefined;
    case 401: return !phoneIssue && code === "UNAUTHORIZED" ? code : undefined;
    case 403:
      if (operatorAccess && code === "FORBIDDEN") return code;
      if ((merchantAdmit || merchantResume || captainAdmit || captainResume) && code === "VERIFICATION_REQUIRED") return code;
      if (merchantResume && code === "MERCHANT_NOT_ACTIVE") return code;
      if ((captainAdmit || captainResume) && code === "CAPTAIN_NOT_APPROVED") return code;
      return captainResume && code === "CAPTAIN_NOT_ACTIVE" ? code : undefined;
    case 404: return operatorAccess && code === "NOT_FOUND" ? code : undefined;
    case 409:
      if (method === "DELETE" && path === ops.revokePersistentIdentitySession.path && code === "SESSION_CONTEXT_CHANGED") return code;
      if (merchantAdmit || captainAdmit) return code === "ALREADY_PROVISIONED" ? code : undefined;
      return (method === "PATCH" && operatorAccess || method === "POST" &&
        (path === ops.establishPersistentIdentitySession.path || path === ops.rotatePersistentIdentitySession.path)) &&
        code === "CONFLICT" ? code : undefined;
    case 429: return phoneIssue && code === "PHONE_CHALLENGE_LIMIT" ? code : undefined;
    case 503: return code === "OWNER_UNAVAILABLE" ? code : undefined;
    default: return undefined;
  }
}

function endpoint(origin: string, path: string): URL {
  if (typeof origin !== "string") {
    throw new IdentityClientError(0, "IDENTITY_ENDPOINT_INVALID");
  }
  let base: URL;
  try {
    base = new URL(origin);
  } catch {
    throw new IdentityClientError(0, "IDENTITY_ENDPOINT_INVALID");
  }

  // Admit the configured origin as written, not a normalized alias.
  const localHttp = base.protocol === "http:" &&
    ["localhost", "127.0.0.1", "10.0.2.2"].includes(base.hostname);
  if (!(base.protocol === "https:" || localHttp) ||
      (origin !== base.origin && origin !== base.origin + "/")) {
    throw new IdentityClientError(0, "IDENTITY_ENDPOINT_UNSAFE");
  }

  // Generated Identity operations and validated permission identifiers use
  // literal ASCII segments only. No query, fragment or encoded route alias.
  if (typeof path !== "string" || !/^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(path)) {
    throw new IdentityClientError(0, "IDENTITY_ENDPOINT_UNSAFE");
  }
  const target = new URL(path, base);
  if (target.href !== base.origin + path) {
    throw new IdentityClientError(0, "IDENTITY_ENDPOINT_UNSAFE");
  }
  return target;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

export function exactKeys(value: Record<string, unknown>, fields: readonly string[]): boolean {
  return Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));
}

/** Identity Go emits RFC3339 timestamps with at most nanosecond precision.
 * Validate the local calendar before conversion: Date.parse normalizes
 * impossible days and 24:00 instead of rejecting them.
 */
export function sessionExpiryMilliseconds(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.(\d{1,9}))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  if (!match || match[0] !== value) return null;
  const [, wall = "", fraction = "", zone = ""] = match;
  const local = Date.parse(wall + "Z");
  if (!Number.isFinite(local) || new Date(local).toISOString().slice(0, 19) !== wall) return null;
  const instant = Date.parse(wall + zone);
  if (!Number.isFinite(instant)) return null;
  // Browser clocks compare milliseconds; truncate rather than extending expiry.
  return instant + Number(fraction.padEnd(3, "0").slice(0, 3));
}

export function validSessionExpiry(value: unknown): value is string {
  const expiry = sessionExpiryMilliseconds(value);
  return expiry !== null && expiry > Date.now();
}

export function isIdentityActorId(value: unknown): value is string {
  // Match the owner's UTF-8 byte domain without depending on native/web
  // availability of TextEncoder or replacing malformed UTF-16 input.
  if (typeof value !== "string" || !value || value.length > 128 ||
      /^\p{White_Space}|\p{White_Space}$/u.test(value) ||
      /[\p{Cc}\p{Cs}]/u.test(value)) return false;
  let bytes = 0;
  for (const scalar of value) {
    const code = scalar.charCodeAt(0);
    bytes += scalar.length === 2 ? 4 : code <= 0x7f ? 1 : code <= 0x7ff ? 2 : 3;
    if (bytes > 128) return false;
  }
  return true;
}

export function sessionFrom(value: unknown): VerifiedIdentitySession {
  const session = record(value);
  if (!session || !exactKeys(session, ["actorId", "role", "sessionExpiresAt"]) ||
      !isIdentityActorId(session.actorId) || typeof session.role !== "string" ||
      !["customer", "merchant", "captain", "operator"].includes(session.role) ||
      !validSessionExpiry(session.sessionExpiresAt)) throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
  return session as unknown as VerifiedIdentitySession;
}

export function issuedSessionFrom(value: unknown): IssuedRoleSession {
  const session = record(value);
  if (!session || !exactKeys(session, ["accessToken", "sessionExpiresAt"]) ||
      !isIdentityCredential(session.accessToken) ||
      !validSessionExpiry(session.sessionExpiresAt)) throw new IdentityClientError(502, "OPERATION_RESULT_UNKNOWN");
  return session as unknown as IssuedRoleSession;
}

function requestBudget(method: Method, path: string, cleanup: boolean): number {
  const operations = identityOperations;
  if (method === "DELETE" && path === operations.revokePersistentIdentitySession.path) {
    return cleanup ? 2_000 : 5_000;
  }
  if ((method === "GET" && path === operations.getVerifiedIdentitySession.path) ||
      (method === "POST" && path === operations.establishPersistentIdentitySession.path)) return 5_000;
  return 10_000;
}

function interrupted(scope: RequestScope): IdentityClientError {
  return new IdentityClientError(0, scope.mutation ? "OPERATION_RESULT_UNKNOWN" :
    scope.caller?.aborted ? "OWNER_RESPONSE_STALE" : "OWNER_NETWORK_UNAVAILABLE");
}

function invalidReply(scope: RequestScope): IdentityClientError {
  return new IdentityClientError(502, scope.mutation ? "OPERATION_RESULT_UNKNOWN" : "OWNER_RESPONSE_INVALID");
}

// The complete owner exchange has one monotonic lifetime. The timer wakes
// stalled IO; a queued timer alone cannot establish that a receipt is current.
function current(scope: RequestScope): boolean {
  return !scope.signal.aborted && !scope.caller?.aborted && performance.now() < scope.expires;
}

function assertCurrent(scope: RequestScope): void {
  if (!current(scope)) throw interrupted(scope);
}

async function receive(reply: Response, representation: Representation, scope: RequestScope): Promise<unknown> {
  return readBoundedBody(reply, {
    mode: representation, maxBytes: representation === "empty" ? 0 : responseByteLimit,
    timeoutMs: responseBodyBudget, expiresAt: scope.expires, signal: scope.signal,
    allowEncoded: true, boundEncoded: true, canonicalEmptyLength: true, allowEmptyChunks: true,
    admitHeaders(headers) { if (headers.get("Cache-Control")?.toLowerCase() !== "no-store") throw new Error("Invalid owner representation"); },
  }, bytes => representation === "empty" ? undefined : parseJSONDocument(decodeHTTPText(bytes), "integer"));
}

async function dispatch(
  target: URL, method: Method, bearer: string | null, payload: Payload | undefined, scope: RequestScope, sessionContext?: string,
): Promise<Response> {
  assertCurrent(scope);
  let stop: (() => void) | undefined;
  const stopped = new Promise<never>((_resolve, reject) => {
    stop = () => reject(interrupted(scope));
    scope.signal.addEventListener("abort", stop, { once: true });
  });
  try {
    return await Promise.race([Promise.resolve().then(async () => {
      assertCurrent(scope);
      // Expo's installed native global uses expo/fetch; explicit request
      // metadata also reaches transports which do not implement Request.cache.
      const response = await fetch(target.toString(), {
        method, signal: scope.signal, redirect: "error", credentials: "omit", cache: "no-store",
        headers: {
          Accept: "application/json", "Cache-Control": "no-store",
          ...(bearer === null ? {} : { Authorization: "Bearer " + bearer }),
          ...(sessionContext === undefined ? {} : { "X-Session-Context": sessionContext }),
          ...(payload === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      });
      if (!current(scope)) {
        discardResponse(response);
        throw interrupted(scope);
      }
      return response;
    }), stopped]);
  } catch {
    throw interrupted(scope);
  } finally {
    if (stop) scope.signal.removeEventListener("abort", stop);
  }
}

async function admit(reply: Response, expectedStatus: number, scope: RequestScope, path: string, method: Method): Promise<unknown> {
  if (!current(scope)) {
    discardResponse(reply);
    throw interrupted(scope);
  }
  const status = reply.status;
  if (status === expectedStatus) {
    try {
      const data = await receive(reply, expectedStatus === 204 ? "empty" : "json", scope);
      assertCurrent(scope);
      return data;
    } catch {
      throw current(scope) ? invalidReply(scope) : interrupted(scope);
    }
  }
  if (reply.ok) {
    discardResponse(reply);
    assertCurrent(scope);
    throw invalidReply(scope);
  }
  let code: string | undefined;
  try {
    code = confirmedOwnerError(path, method, status, await receive(reply, "json", scope));
  } catch { /* An unavailable representation cannot establish a refusal. */ }
  assertCurrent(scope);
  // A failed owner command may already have committed. No error payload can
  // turn a server failure into confirmed rejection or authorize replay.
  if (scope.mutation && status >= 500) {
    throw new IdentityClientError(status, "OPERATION_RESULT_UNKNOWN");
  }
  if (code !== undefined) throw new IdentityClientError(status, code, reply.headers.get("Retry-After"));
  if (status >= 500) throw new IdentityClientError(503, "OWNER_REQUEST_FAILED");
  throw invalidReply(scope);
}

export async function ownerRequest(
  baseUrl: string, path: string, bearer: string | null,
  method: Method, expectedStatus: number, caller?: AbortSignal,
  payload?: Payload, cleanup = false, sessionContext?: string,
): Promise<unknown> {
  if (bearer !== null && !isIdentityCredential(bearer)) {
    throw new IdentityClientError(401, "UNAUTHORIZED");
  }
  if (sessionContext !== undefined && (method !== "DELETE" || path !== identityOperations.revokePersistentIdentitySession.path)) {
    throw new IdentityClientError(400, "INVALID_REQUEST");
  }
  const target = endpoint(baseUrl, path);
  const lifetime = new AbortController();
  const budget = requestBudget(method, path, cleanup);
  const scope: RequestScope = {
    signal: lifetime.signal, caller, mutation: method !== "GET", expires: performance.now() + budget,
  };
  const stop = () => lifetime.abort();
  caller?.addEventListener("abort", stop, { once: true });
  if (caller?.aborted) stop();
  const deadline = setTimeout(stop, budget);
  try {
    const value = await admit(await dispatch(target, method, bearer, payload, scope, sessionContext), expectedStatus, scope, path, method);
    assertCurrent(scope);
    return value;
  } finally {
    clearTimeout(deadline);
    caller?.removeEventListener("abort", stop);
    if (!current(scope) && !lifetime.signal.aborted) stop();
  }
}
