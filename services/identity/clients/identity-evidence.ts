import { captureJsonRecord, createMonotonicClock } from "@bthwani/http-json";
import { IdentityClientError } from "./owner-response.ts";
export type IdentityRole = "customer" | "merchant" | "captain" | "operator";
export interface VerifiedIdentitySession {
  actorId: string;
  role: IdentityRole;
  sessionExpiresAt: string;
  familyId?: string;
}
export interface IssuedRoleSession {
  accessToken: string;
  sessionExpiresAt: string;
}

const credential = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const identityFamily = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export function isIdentityFamilyId(value: unknown): value is string {
  return typeof value === "string" && identityFamily.test(value);
}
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

/** Each observation is one nondecreasing, permanently retired-on-failure
 * time source. Capture even caller-supplied sources once: a repaired clock
 * must not resurrect a rejected receipt or be admitted through composition. */
const retainedClocks = new WeakMap<() => number, () => number>();
function retainExpiryClock(source: () => number): () => number {
  const retained = retainedClocks.get(source);
  if (retained) return retained;
  let latest = 0;
  let retired = false;
  const read = () => {
    if (!retired) {
      try {
        const value = source();
        if (Number.isFinite(value) && value >= latest && value <= Number.MAX_SAFE_INTEGER) {
          latest = value;
          return latest;
        }
      } catch { /* The failed observation is not recoverable. */ }
      retired = true;
    }
    return Infinity;
  };
  retainedClocks.set(source, read);
  retainedClocks.set(read, read);
  return read;
}

/** Project native monotonic elapsed time onto the latest admitted wall-time
 * anchor. Legitimate backward wall corrections never extend authority;
 * invalid clock samples permanently retire this observation. */
export function createIdentityExpiryClock(): () => number {
  const sample = createMonotonicClock();
  function wallTime(): number | null {
    const wall = Date.now();
    return Number.isSafeInteger(wall) && wall >= 0 && wall <= 8_640_000_000_000_000 ? wall : null;
  }
  let anchorWall: number | null = null;
  let anchorMonotonic: number | null = null;
  try {
    anchorWall = wallTime();
    anchorMonotonic = sample();
  } catch { /* An unavailable initial observation remains unavailable. */ }
  return retainExpiryClock(() => {
    if (anchorWall === null || anchorMonotonic === null) return Infinity;
    const wall = wallTime();
    const monotonic = sample();
    if (wall === null || monotonic === null) return Infinity;
    const projected = anchorWall + (monotonic - anchorMonotonic);
    if (wall > projected) {
      anchorWall = wall;
      anchorMonotonic = monotonic;
      return wall;
    }
    return projected;
  });
}

/** A detached receipt retains its original observation, not a renewed wall
 * anchor. Re-admission may add a narrower independent visit but cannot
 * mutate an earlier consumer's authority. */
const sessionClocks = new WeakMap<object, () => number>();
export function identitySessionClock(session: object, admittedNow?: () => number): () => number {
  let now = sessionClocks.get(session);
  if (!now) {
    now = admittedNow === undefined ? createIdentityExpiryClock() : retainExpiryClock(admittedNow);
    sessionClocks.set(session, now);
  }
  return now;
}

// Compositions share the permanently retained leaf observations. Flatten
// repeated compositions without discarding a leaf's failure or accumulating
// recursive clock chains. Each independent receipt keeps its own scope.
const clockSources = new WeakMap<() => number, readonly (() => number)[]>();
function combineExpiryClocks(first: () => number, second: () => number): () => number {
  const incoming = retainExpiryClock(second);
  if (first === incoming) return first;
  const left = clockSources.get(first) ?? [first];
  const right = clockSources.get(incoming) ?? [incoming];
  const sources = [...new Set([...left, ...right])];
  if (sources.length === left.length) return first;
  if (sources.length === right.length) return incoming;
  const now = retainExpiryClock(() => {
    let latest = 0;
    for (const source of sources) latest = Math.max(latest, source());
    return latest;
  });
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
  const session = captureJsonRecord(value, ["actorId", "role", "sessionExpiresAt"], ["familyId"]);
  if (!session ||
      !isIdentityActorId(session.actorId) || typeof session.role !== "string" ||
      !["customer", "merchant", "captain", "operator"].includes(session.role) ||
      (Object.hasOwn(session, "familyId") && !isIdentityFamilyId(session.familyId))) {
    throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
  }
  const now = identityReceiptClock(value as object, admittedNow);
  if (!validSessionExpiry(session.sessionExpiresAt, now())) throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
  const admitted = Object.freeze({ actorId: session.actorId, role: session.role as VerifiedIdentitySession["role"],
    sessionExpiresAt: session.sessionExpiresAt, ...(session.familyId === undefined ? {} : { familyId: session.familyId as string }) });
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
