import { type CaptainStanding, CaptainStandingError } from "@bthwani/dsh";
import type { VerifiedIdentitySession } from "@bthwani/identity";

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
