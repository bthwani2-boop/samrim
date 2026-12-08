import { DshPublicError } from "@bthwani/dsh";
import { createHttpDeadline } from "@bthwani/http-json";
import { type BrowserIdentitySession, identitySessionClock, identitySessionExpiryMilliseconds, isIdentityPermissionDenied, isIdentitySessionDenied } from "@bthwani/identity";

export type DshCommandScope = "store-policy" | "catalog-category" | "catalog-vertical" | "captain-standing" | "stage-target";
type Refusal =
  | { status: "denied"; httpStatus: 401 | 403 }
  | { status: "rejected" | "conflict" | "unknown" };

/** Presentation only: the owner SDK admits the operation-specific response.
 * An Identity failure cannot establish a DSH resource outcome. Preserve
 * unknown operations, including reused identities and interrupted attempts.
 * The resource scope determines the meaning of admitted DSH refusals. */
function classifyRefusal(scope: DshCommandScope, error: unknown): Refusal {
  if (isIdentitySessionDenied(error)) return { status: "denied", httpStatus: 401 };
  if (isIdentityPermissionDenied(error)) return { status: "denied", httpStatus: 403 };
  if (!(error instanceof DshPublicError)) return { status: "unknown" };
  const { status, code } = error;
  if (status === 401 && ["UNAUTHENTICATED", "UNAUTHORIZED"].includes(code)) return { status: "denied", httpStatus: 401 };
  if (status === 403 && (code === "FORBIDDEN" || (scope !== "captain-standing" && code === "STORE_OPERATION_FORBIDDEN"))) {
    return { status: "denied", httpStatus: 403 };
  }
  switch (scope) {
    case "store-policy":
      if (status === 400 && ["INVALID_OPERATIONAL_CHANGE", "INVALID_STORE_REGISTRATION"].includes(code)) return { status: "rejected" };
      if ((status === 404 && code === "STORE_NOT_FOUND") ||
        (status === 409 && ["STORE_AVAILABILITY_VERSION_CONFLICT", "OPERATIONAL_POLICY_VERSION_CONFLICT", "STORE_REGISTRATION_POLICY_CHANGED"].includes(code))) return { status: "conflict" };
      break;
    case "catalog-category":
    case "catalog-vertical":
      if (status === 400 && ["INVALID_REQUEST", "INVALID_OPERATIONAL_CHANGE"].includes(code)) return { status: "rejected" };
      if (scope === "catalog-category" && status === 404 && code === "STORE_NOT_FOUND") return { status: "rejected" };
      if (status === 409 && code === (scope === "catalog-category" ? "CATALOG_CATEGORY_CONFLICT" : "CATALOG_VERTICAL_CONFLICT")) return { status: "conflict" };
      break;
    case "captain-standing":
      if (status === 400 && code === "INVALID_REQUEST") return { status: "rejected" };
      if (status === 409 && code === "CAPTAIN_STANDING_VERSION_CONFLICT") return { status: "conflict" };
      break;
    case "stage-target":
      if (status === 400 && code === "INVALID_REQUEST") return { status: "rejected" };
      if (status === 409 && code === "VERSION_CONFLICT") return { status: "conflict" };
      break;
  }
  return { status: "unknown" };
}

/** One bounded client settlement, not an owner authorization engine.
 * Every observation belongs to the initiating command. Bracket Identity
 * evidence with the original monotonic budget and conservatively include
 * the elapsed observation interval in the earliest absolute receipt bound.
 * Cancellation, invalid time, reentry and elapsed evidence retire the visit
 * irreversibly. Native timeout wakes stalled IO but never admits a result.
 */
export function dshCommandLifetime(scope: DshCommandScope, session: BrowserIdentitySession, parent?: AbortSignal) {
  const deadline = createHttpDeadline(10_000);
  const now = identitySessionClock(session);
  const signal = AbortSignal.any([AbortSignal.timeout(10_000), ...(parent ? [parent] : [])]);
  let bound = identitySessionExpiryMilliseconds(session.sessionExpiresAt) ?? 0;
  let observing = false;
  let retired = false;

  function current(): boolean {
    if (retired || observing || signal.aborted) {
      retired = true;
      return false;
    }
    observing = true;
    let admitted = false;
    try {
      const before = deadline.remaining();
      if (before <= 0 || retired || signal.aborted) return false;
      const observed = now();
      const remaining = deadline.remaining();
      admitted = !retired && !signal.aborted && remaining > 0 &&
        Number.isFinite(observed) && observed + (before - remaining) < bound;
      return admitted;
    } finally {
      observing = false;
      if (!admitted) retired = true;
    }
  }

  function requireCurrent() {
    if (!current()) throw new Error("DSH_OPERATION_EXPIRED");
  }

  function admit(expiresAt: number) {
    if (!Number.isSafeInteger(expiresAt)) retired = true;
    else bound = Math.min(bound, expiresAt);
    requireCurrent();
  }

  function refusal(error: unknown): Refusal {
    if (error instanceof DshPublicError && error.settledExpiresAt !== undefined) {
      try { admit(error.settledExpiresAt); }
      catch { return { status: "unknown" }; }
      return classifyRefusal(scope, error);
    }
    return current() ? classifyRefusal(scope, error) : { status: "unknown" };
  }

  return Object.freeze({ scope, session, signal, current, requireCurrent, admit, refusal });
}
