import { type CaptainStanding, CaptainStandingError, captainStandingFrom } from "@bthwani/dsh";
import { IdentityClientError, parseBrowserIdentitySession, type VerifiedIdentitySession } from "@bthwani/identity";
import { type CaptainSessionView, captureCaptainSession } from "./captain-session.ts";

export type CaptainAdmissionState = Readonly<{
  enabled: boolean;
  standingReady: boolean;
  recoveryRequired: boolean;
  session: VerifiedIdentitySession | null;
  familyId?: string;
  standing?: CaptainStanding;
}>;
export type CaptainVerifiedResult = Readonly<
  { state: "pending" } | { state: "approved"; session: VerifiedIdentitySession; familyId?: string }
>;
export type CaptainFamily = Readonly<{ actorId: string; familyId: string }>;
export type CaptainAdmissionPort = Readonly<{
  read: (signal: AbortSignal, expected?: CaptainFamily) => Promise<CaptainAdmissionState>;
  requestCode: (phone: string, signal: AbortSignal) => Promise<string>;
  verify: (ticket: string, code: string, signal: AbortSignal) => Promise<CaptainVerifiedResult>;
  leave: (signal: AbortSignal, actorId?: string, familyId?: string) => Promise<void>;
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
export function captureCaptainAdmission(value: CaptainAdmissionState, now: () => number): Readonly<{ admission: Readonly<Omit<CaptainAdmissionState, "session"> & { session: CaptainSessionView | null }>; expiresAt: number | null }> {
  const invalid = () => new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
  const { enabled, standingReady, recoveryRequired, session: original, familyId, standing } = value;
  if (typeof enabled !== "boolean" || typeof standingReady !== "boolean" || typeof recoveryRequired !== "boolean" ||
      (!enabled && (standingReady || recoveryRequired || original !== null))) throw invalid();
  const flags = { enabled, standingReady, recoveryRequired };
  if (original === null) {
    if (familyId !== undefined || standing !== undefined) throw invalid();
    return { admission: Object.freeze({ ...flags, session: null }), expiresAt: null } as const;
  }
  const evidence = captureCaptainSession(original, now);
  if (!enabled || !evidence) throw invalid();
  const { session, expiresAt } = evidence;
  const context = familyId === undefined ? {} : { familyId: parseBrowserIdentitySession({ ...session, familyId }).familyId };
  if (recoveryRequired) {
    if (standing !== undefined) throw invalid();
    return { admission: Object.freeze({ ...flags, ...context, session }), expiresAt } as const;
  }
  if (!standingReady) throw invalid();
  try {
    return { admission: Object.freeze({ ...flags, ...context, session, standing: Object.freeze(captainStandingFrom(standing, session.actorId)) }), expiresAt } as const;
  } catch { throw invalid(); }
}
