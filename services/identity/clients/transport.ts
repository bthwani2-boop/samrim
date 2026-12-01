import { identityOperations } from "./generated/identity-operations.ts";
import type { IssuedRoleSession, VerifiedIdentitySession } from "./types.ts";

export class IdentityClientError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string) {
    super(code);
    this.name = "IdentityClientError";
    this.status = status;
    this.code = code;
  }
}

type Method = "GET" | "POST" | "PATCH" | "DELETE";
type Payload = Record<string, string | number>;
type Representation = "json" | "empty";
type RequestScope = Readonly<{ signal: AbortSignal; caller: AbortSignal | undefined; mutation: boolean }>;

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
  // The owner uses Go strings.TrimSpace, unicode.IsControl and valid UTF-8.
  return typeof value === "string" && value.length > 0 &&
    !/^\p{White_Space}|\p{White_Space}$/u.test(value) &&
    !/[\p{Cc}\p{Cs}]/u.test(value) && new TextEncoder().encode(value).length <= 128;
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

async function within<T>(signal: AbortSignal, run: () => Promise<T>, bodyBudget?: number): Promise<T> {
  if (signal.aborted) throw new Error("Owner request ended");
  let stop: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    stop = () => reject(new Error("Owner request ended"));
    signal.addEventListener("abort", stop, { once: true });
    if (bodyBudget !== undefined) timer = setTimeout(stop, bodyBudget);
  });
  try {
    return await Promise.race([Promise.resolve().then(() => {
      if (signal.aborted) throw new Error("Owner request ended");
      return run();
    }), deadline]);
  } finally {
    if (stop) signal.removeEventListener("abort", stop);
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function discard(acquire: () => { cancel(): Promise<void> } | null): Promise<void> {
  try { await acquire()?.cancel(); } catch { /* Cleanup cannot change owner evidence. */ }
}

function discardReply(reply: Response): void {
  void discard(() => {
    const stream = reply.body;
    return stream && !stream.locked ? stream : null;
  });
}

type OwnerFrame = Readonly<{ ceiling: number; expectedBytes: number | null }>;

function ownerFrame(headers: Headers, representation: Representation): OwnerFrame | null {
  // Identity publishes one exact no-store directive, not a list of hints.
  if (headers.get("Cache-Control")?.toLowerCase() !== "no-store") return null;
  const length = headers.get("Content-Length");
  const transfer = headers.get("Transfer-Encoding");
  const encoding = headers.get("Content-Encoding")?.toLowerCase() ?? "identity";

  if (representation === "empty") {
    return (length === null || length === "0") && transfer === null && encoding === "identity"
      ? { ceiling: 0, expectedBytes: 0 } : null;
  }

  const media = headers.get("Content-Type");
  if (media === null || !/^application\/json(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8"))?$/i.test(media)) {
    return null;
  }
  if (transfer !== null && (length !== null || transfer.toLowerCase() !== "chunked")) return null;
  const declared = length === null ? null : Number(length);
  if (declared !== null && (!/^\d+$/.test(length ?? "") || !Number.isSafeInteger(declared) ||
      declared <= 0 || declared > responseByteLimit)) return null;

  if (encoding === "identity") {
    return { ceiling: declared ?? responseByteLimit, expectedBytes: declared };
  }
  // Fetch exposes decoded bytes for supported content codings; the declared
  // length describes the encoded representation, not the decoded stream.
  return ["gzip", "deflate", "br", "zstd"].includes(encoding)
    ? { ceiling: responseByteLimit, expectedBytes: null } : null;
}

// Identity exposes only exact safe-integer permission revisions as numbers.
// Validate their original decimal tokens, independently of runtime reviver
// context support and without allocating exponent-sized integers.
function exactWireInteger(lexeme: string): boolean {
  const value = Number(lexeme);
  if (!Number.isSafeInteger(value)) return false;
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(lexeme);
  if (!match) return false;
  const fraction = match[3] ?? "";
  const digits = ((match[2] ?? "") + fraction).replace(/^0+/, "");
  if (digits.length === 0 && value === 0) return true;
  const significant = digits.replace(/0+$/, "");
  const shift = Number(match[4] ?? "0") - fraction.length + digits.length - significant.length;
  return Number.isSafeInteger(shift) && shift >= 0 && shift <= 15 &&
    significant.length + shift <= 16 &&
    (match[1] ?? "") + significant + "0".repeat(shift) === String(value);
}

// The native parser owns JSON syntax. Inspect the same bounded document for
// ambiguous member names and numeric precision lost during ordinary parsing.
function parseOwnerJSON(text: string): unknown {
  const parsed: unknown = JSON.parse(text);
  const stack: (Set<string> | null)[] = [];
  const tokens = /"(?:[^"\\]|\\[\s\S])*"|[{}\[\]]|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/g;
  for (const token of text.matchAll(tokens)) {
    const lexeme = token[0];
    switch (lexeme) {
      case "{": stack.push(new Set<string>()); break;
      case "[": stack.push(null); break;
      case "}":
      case "]": stack.pop(); break;
      default: {
        if (lexeme[0] !== '"') {
          if (!exactWireInteger(lexeme)) throw new Error("Invalid Identity owner integer");
          break;
        }
        let after = token.index + lexeme.length;
        while (after < text.length && /[ \t\r\n]/.test(text.charAt(after))) after++;
        if (text.charAt(after) !== ":") break;
        const names = stack.at(-1);
        const name: string = JSON.parse(lexeme);
        if (!names || names.has(name)) throw new Error("Duplicate Identity owner member");
        names.add(name);
      }
    }
  }
  return parsed;
}

async function receive(reply: Response, representation: Representation, signal: AbortSignal): Promise<unknown> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let ended = false;
  try {
    const frame = ownerFrame(reply.headers, representation);
    if (!frame) throw new Error("Invalid owner representation");
    const body = reply.body;
    // Browser fetch uses null for an empty response; Expo fetch exposes a stream.
    if (representation === "empty" && body === null) return undefined;
    if (!body?.getReader) throw new Error("Missing owner byte stream");
    reader = body.getReader();
    const source = reader;
    const expires = performance.now() + responseBodyBudget;
    const bytes = await within(signal, async () => {
      const buffer = new Uint8Array(frame.ceiling);
      let size = 0;
      const assertCurrent = () => {
        if (signal.aborted || performance.now() >= expires) throw new Error("Owner body deadline");
      };
      for (;;) {
        assertCurrent();
        const chunk = await source.read();
        assertCurrent();
        if (chunk.done) {
          ended = true;
          if (frame.expectedBytes !== null && size !== frame.expectedBytes) {
            throw new Error("Owner length mismatch");
          }
          return buffer.subarray(0, size);
        }
        if (!(chunk.value instanceof Uint8Array) || chunk.value.byteLength > buffer.length - size) {
          throw new Error("Owner byte limit");
        }
        buffer.set(chunk.value, size);
        size += chunk.value.byteLength;
      }
    }, responseBodyBudget);
    if (representation === "empty") return undefined;
    // Keep the BOM visible to the native JSON parser, which rejects it.
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return parseOwnerJSON(text);
  } finally {
    if (reader) {
      const acquired = reader;
      if (!ended) void discard(() => acquired);
      try {
        acquired.releaseLock();
      } catch {
        // Adapter cleanup cannot change admitted or rejected owner evidence.
      }
    } else {
      // Acquisition failed or was not needed; only discard an unlocked body.
      discardReply(reply);
    }
  }
}

async function dispatch(
  target: URL, method: Method, bearer: string | null, payload: Payload | undefined, scope: RequestScope,
): Promise<Response> {
  try {
    return await within(scope.signal, async () => {
      // Expo's installed native global uses expo/fetch; explicit request
      // metadata also reaches transports which do not implement Request.cache.
      const response = await fetch(target.toString(), {
        method, signal: scope.signal, redirect: "error", credentials: "omit", cache: "no-store",
        headers: {
          Accept: "application/json", "Cache-Control": "no-store",
          ...(bearer === null ? {} : { Authorization: "Bearer " + bearer }),
          ...(payload === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      });
      if (scope.signal.aborted) discardReply(response);
      return response;
    });
  } catch {
    throw interrupted(scope);
  }
}

async function admit(reply: Response, expectedStatus: number, scope: RequestScope, path: string, method: Method): Promise<unknown> {
  if (scope.signal.aborted) {
    discardReply(reply);
    throw interrupted(scope);
  }
  if (reply.status === expectedStatus) {
    try {
      const data = await receive(reply, expectedStatus === 204 ? "empty" : "json", scope.signal);
      if (scope.signal.aborted) throw interrupted(scope);
      return data;
    } catch {
      throw scope.signal.aborted ? interrupted(scope) : invalidReply(scope);
    }
  }
  if (reply.ok) {
    discardReply(reply);
    throw invalidReply(scope);
  }
  let code: string | undefined;
  try {
    code = confirmedOwnerError(path, method, reply.status, await receive(reply, "json", scope.signal));
  } catch { /* An unavailable representation cannot establish a refusal. */ }
  if (scope.signal.aborted) throw interrupted(scope);
  // A failed owner command may already have committed. No error payload can
  // turn a server failure into confirmed rejection or authorize replay.
  if (scope.mutation && reply.status >= 500) {
    throw new IdentityClientError(reply.status, "OPERATION_RESULT_UNKNOWN");
  }
  if (code !== undefined) throw new IdentityClientError(reply.status, code);
  if (reply.status >= 500) throw new IdentityClientError(503, "OWNER_REQUEST_FAILED");
  throw invalidReply(scope);
}

export async function ownerRequest(
  baseUrl: string, path: string, bearer: string | null,
  method: Method, expectedStatus: number, caller?: AbortSignal,
  payload?: Payload, cleanup = false,
): Promise<unknown> {
  if (bearer !== null && !isIdentityCredential(bearer)) {
    throw new IdentityClientError(401, "UNAUTHORIZED");
  }
  const target = endpoint(baseUrl, path);
  const lifetime = new AbortController();
  const scope: RequestScope = { signal: lifetime.signal, caller, mutation: method !== "GET" };
  const stop = () => lifetime.abort();
  caller?.addEventListener("abort", stop, { once: true });
  if (caller?.aborted) stop();
  const deadline = setTimeout(stop, requestBudget(method, path, cleanup));
  try {
    return await admit(await dispatch(target, method, bearer, payload, scope), expectedStatus, scope, path, method);
  } finally {
    clearTimeout(deadline);
    caller?.removeEventListener("abort", stop);
  }
}
