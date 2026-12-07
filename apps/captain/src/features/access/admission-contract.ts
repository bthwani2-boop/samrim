import { type CaptainStanding, CaptainStandingError, captainStandingFrom } from "@bthwani/dsh";
import { captureJsonRecord } from "@bthwani/http-json";
import { IdentityClientError, parseBrowserIdentitySession, type VerifiedIdentitySession } from "@bthwani/identity";
import { type CaptainSessionView, captureCaptainSession } from "./captain-session.ts";

export type CaptainAdmissionState = Readonly<{
  enabled: boolean;
  standingReady: boolean;
  session: VerifiedIdentitySession | null;
  familyId?: string;
  standing?: CaptainStanding;
}>;
/** The admission envelope distinguishes Identity from DSH standing.
 * A missing standing never authorizes the workspace. */
export function captainAdmission(enabled: boolean, standingReady: boolean,
  session: VerifiedIdentitySession | null, familyId?: string, standing?: CaptainStanding): CaptainAdmissionState {
  return Object.freeze({ enabled, standingReady, session,
    ...(familyId === undefined ? {} : { familyId }),
    ...(standing === undefined ? {} : { standing }) });
}

export type CaptainVerifiedResult = Readonly<
  { state: "pending" } | { state: "approved"; session: VerifiedIdentitySession; familyId?: string }
>;
export type CaptainFamily = Readonly<{ actorId: string; familyId: string }>;
export type CaptainAdmissionPort = Readonly<{
  read: (signal: AbortSignal, expected?: CaptainFamily) => Promise<CaptainAdmissionState>;
  requestCode: (phone: string, signal: AbortSignal) => Promise<string>;
  verify: (ticket: string, code: string, signal: AbortSignal) => Promise<CaptainVerifiedResult>;
  leave: (signal: AbortSignal, actorId: string, familyId?: string) => Promise<void>;
}>;
export function captainFamily(session: VerifiedIdentitySession | null, familyId?: string): CaptainFamily | undefined {
  return session && familyId !== undefined ? Object.freeze({ actorId: session.actorId, familyId }) : undefined;
}

// Only the definitive DSH refusal admits a logout-only Identity context.
// Unavailable, ambiguous or malformed owner outcomes are not refusals.
export function captainEligibilityDenied(error: unknown): boolean {
  return error instanceof CaptainStandingError && error.status === 403 && error.code === "CAPTAIN_NOT_ELIGIBLE";
}

export function captainStandingDenied(error: unknown): boolean {
  return captainEligibilityDenied(error) ||
    (error instanceof CaptainStandingError && error.status === 403 && error.code === "FORBIDDEN");
}

// Presentation accepts one canonical admission envelope, not independent
// truthiness decisions. Identity and DSH still validate their own evidence.
export function captureCaptainAdmission(value: unknown, now: () => number): Readonly<{ admission: Readonly<Omit<CaptainAdmissionState, "session"> & { session: CaptainSessionView | null }>; expiresAt: number | null }> {
  const invalid = () => new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
  const fields = captureJsonRecord(value, ["enabled", "standingReady", "session"], ["familyId", "standing"]);
  if (!fields) throw invalid();
  const { enabled, standingReady, session: original, familyId, standing } = fields;
  if (typeof enabled !== "boolean" || typeof standingReady !== "boolean" ||
      (!enabled && (standingReady || original !== null))) throw invalid();
  const flags = { enabled, standingReady };
  if (original === null) {
    if (familyId !== undefined || standing !== undefined) throw invalid();
    return { admission: Object.freeze({ ...flags, session: null }), expiresAt: null } as const;
  }
  const evidence = captureSessionContext(original, familyId, now);
  if (!enabled || !evidence) throw invalid();
  const { session, expiresAt, context } = evidence;
  if (standing === undefined) {
    return { admission: Object.freeze({ ...flags, ...context, session }), expiresAt } as const;
  }
  if (!standingReady) throw invalid();
  try {
    return { admission: Object.freeze({ ...flags, ...context, session, standing: Object.freeze(captainStandingFrom(standing, session.actorId)) }), expiresAt } as const;
  } catch { throw invalid(); }
}

// The same detached Identity receipt and family contract is required for
// both an admission read and the outcome of a consumed phone challenge.
function captureSessionContext(original: unknown, familyId: unknown, now: () => number) {
  const evidence = captureCaptainSession(original, now);
  if (!evidence) return null;
  const context = familyId === undefined ? {} : { familyId: parseBrowserIdentitySession({ ...evidence.session, familyId }, evidence.now).familyId };
  return { ...evidence, context };
}

export function captureCaptainVerification(value: unknown, now: () => number): CaptainVerifiedResult {
  try {
    const fields = captureJsonRecord(value, ["state"], ["session", "familyId"]);
    if (fields?.state === "pending" && Object.keys(fields).length === 1) return Object.freeze({ state: "pending" });
    if (fields?.state === "approved") {
      const evidence = captureSessionContext(fields.session, fields.familyId, now);
      if (evidence) return Object.freeze({ state: "approved", session: evidence.session, ...evidence.context });
    }
  } catch { /* No malformed verification can authorize a reconciliation. */ }
  throw new IdentityClientError(502, "PHONE_CHALLENGE_CONSUMED");
}
