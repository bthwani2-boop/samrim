import { captureJsonRecord, createMonotonicClock } from "@bthwani/http-json";
import { IdentityClientError } from "./owner-response.ts";
export type IdentityRole = "customer" | "merchant" | "captain" | "operator";
export interface VerifiedIdentitySession {
  actorId: string;
  role: IdentityRole;
  sessionExpiresAt: string;
}
export interface IssuedRoleSession {
  accessToken: string;
  sessionExpiresAt: string;
}

const credential = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
export function isIdentityCredential(value: unknown): value is string {
  return typeof value === "string" && value.length === 43 && credential.test(value);
}
/** Canonical Identity-issued 68-byte browser owner grant wire identity.
 * Format admission is not authorization; owner resolution remains mandatory. */
export function isIdentityOwnerGrant(value: unknown): value is string {
  return typeof value === "string" && value.length === 91 && /^[A-Za-z0-9_-]{90}[AEIMQUYcgkosw048]$/.test(value);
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

/** A browser visit must not regain expired Identity authority when the
 * wall clock moves backwards. Project elapsed monotonic time onto the most
 * recent nondecreasing wall-time anchor. A forward wall correction tightens
 * the bound; an invalid monotonic clock fails closed for this visit.
 * This is a client-side deadline, not a substitute for owner verification. */
export function createIdentityExpiryClock(): () => number {
  let anchorWall = Date.now();
  const sample = createMonotonicClock();
  let anchorMonotonic = sample();
  return () => {
    const wall = Date.now(), monotonic = sample();
    if (!Number.isFinite(anchorWall) || anchorMonotonic === null ||
        !Number.isFinite(wall) || monotonic === null) {
      anchorWall = Infinity;
      return Infinity;
    }
    const estimated = anchorWall + (monotonic - anchorMonotonic);
    if (wall > estimated) {
      anchorWall = wall;
      anchorMonotonic = monotonic;
      return wall;
    }
    return estimated;
  };
}

/** A detached receipt retains one original observation clock. Reusing an
 * admitted receipt must never establish a new wall-time anchor. This clock
 * constrains presentation only; Identity still owns actual authorization. */
const sessionClocks = new WeakMap<object, () => number>();
export function identitySessionClock(session: object, admittedNow?: () => number): () => number {
  let now = sessionClocks.get(session);
  if (!now) {
    now = admittedNow ?? createIdentityExpiryClock();
    sessionClocks.set(session, now);
  }
  return now;
}

// A derived receipt keeps every contributing observation, without mutating
// the clock of a prior independent consumer. Flatten repeated compositions
// so re-admission of the same evidence never builds a recursive clock chain.
const clockSources = new WeakMap<() => number, readonly (() => number)[]>();
function combineExpiryClocks(first: () => number, second: () => number): () => number {
  if (first === second) return first;
  const left = clockSources.get(first) ?? [first];
  const right = clockSources.get(second) ?? [second];
  const sources = [...new Set([...left, ...right])];
  if (sources.length === left.length) return first;
  if (sources.length === right.length) return second;
  const now = () => {
    let latest = 0;
    for (const source of sources) {
      const value = source();
      if (!Number.isFinite(value) || value < 0) return Infinity;
      latest = Math.max(latest, value);
    }
    return latest;
  };
  clockSources.set(now, sources);
  return now;
}

export function identityReceiptClock(receipt: object, admittedNow?: () => number): () => number {
  const original = identitySessionClock(receipt, admittedNow);
  return admittedNow === undefined ? original : combineExpiryClocks(original, admittedNow);
}

export function validSessionExpiry(value: unknown, now: number): value is string {
  const expiry = sessionExpiryMilliseconds(value);
  return expiry !== null && Number.isFinite(now) && now >= 0 && expiry > now;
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

export function sessionFrom(value: unknown, admittedNow?: () => number): VerifiedIdentitySession {
  const session = captureJsonRecord(value, ["actorId", "role", "sessionExpiresAt"]);
  if (!session ||
      !isIdentityActorId(session.actorId) || typeof session.role !== "string" ||
      !["customer", "merchant", "captain", "operator"].includes(session.role)) {
    throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
  }
  const now = identityReceiptClock(value as object, admittedNow);
  if (!validSessionExpiry(session.sessionExpiresAt, now())) throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
  const admitted = Object.freeze({ actorId: session.actorId, role: session.role as VerifiedIdentitySession["role"], sessionExpiresAt: session.sessionExpiresAt });
  identitySessionClock(admitted, now);
  return admitted;
}

export function issuedSessionFrom(value: unknown, admittedNow?: () => number): IssuedRoleSession {
  const session = captureJsonRecord(value, ["accessToken", "sessionExpiresAt"]);
  if (!session || !isIdentityCredential(session.accessToken)) throw new IdentityClientError(502, "OPERATION_RESULT_UNKNOWN");
  const now = identityReceiptClock(value as object, admittedNow);
  if (!validSessionExpiry(session.sessionExpiresAt, now())) throw new IdentityClientError(502, "OPERATION_RESULT_UNKNOWN");
  const admitted = Object.freeze({ accessToken: session.accessToken, sessionExpiresAt: session.sessionExpiresAt });
  identitySessionClock(admitted, now);
  return admitted;
}

/** Issuance and later verification may only narrow a principal's lifetime.
 * Keep both original observation clocks through detached handoffs. */
export function constrainIdentitySessionLifetime(session: VerifiedIdentitySession, bound: Pick<IssuedRoleSession, "sessionExpiresAt">, boundFailure: "OWNER_RESPONSE_INVALID" | "OPERATION_RESULT_UNKNOWN" = "OWNER_RESPONSE_INVALID"): VerifiedIdentitySession {
  const principal = sessionFrom(session);
  let field: PropertyDescriptor | undefined;
  try { field = Object.getOwnPropertyDescriptor(bound, "sessionExpiresAt"); } catch { /* invalid evidence */ }
  if (!field || !Object.hasOwn(field, "value")) throw new IdentityClientError(502, boundFailure);
  const boundExpiry: unknown = field.value;
  const boundNow = identitySessionClock(bound);
  const principalNow = identitySessionClock(principal);
  const now = combineExpiryClocks(principalNow, boundNow);
  const observed = now();
  if (!validSessionExpiry(boundExpiry, observed)) throw new IdentityClientError(502, boundFailure);
  if (!validSessionExpiry(principal.sessionExpiresAt, observed)) throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
  const initialEnd = sessionExpiryMilliseconds(principal.sessionExpiresAt);
  const boundEnd = sessionExpiryMilliseconds(boundExpiry);
  if (initialEnd === null || boundEnd === null) throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
  return sessionFrom({ ...principal, sessionExpiresAt: boundEnd < initialEnd ? boundExpiry : principal.sessionExpiresAt }, now);
}

export function isOperatorActorId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value);
}
