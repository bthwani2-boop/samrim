import { type CaptainStandingStatus,
  createBrowserCaptainReview, dshDevelopmentBrowserOrigin, isCaptainStandingActorId, type OperatorCaptainStanding, type OperatorCaptainStandingChange, operatorCaptainStandingChangeFrom } from "@bthwani/dsh";
import { type BrowserIdentitySession, identityDevelopmentBrowserOrigin, isIdentityActorId } from "@bthwani/identity";
import { dshCommandRefusal } from "../command-recovery/dsh-command-refusal.ts";
import { createPendingCommandRecovery } from "../command-recovery/pending-command.ts";

export function captainStandingRecovery(operatorId: string, actorId: string) {
  if (!isIdentityActorId(operatorId) || !isCaptainStandingActorId(actorId)) throw Error("INVALID_CAPTAIN_RECOVERY_SCOPE");
  return createPendingCommandRecovery("bthwani:captain-standing:pending:" + JSON.stringify([operatorId, actorId]), value => {
    const command = operatorCaptainStandingChangeFrom(value);
    if (!command) throw Error("INVALID_CAPTAIN_RECOVERY");
    return Object.freeze(command);
  });
}

export const captainStatusLabels: Readonly<Record<CaptainStandingStatus, string>> = {
  PENDING: "بانتظار المراجعة",
  APPROVED: "معتمد",
  SUSPENDED: "موقوف",
  REVOKED: "ملغى",
};
export function captainProfilePath(actorId: unknown): string | undefined {
  return isCaptainStandingActorId(actorId) ? "/captains/" + encodeURIComponent(actorId) : undefined;
}
type CaptainReviewOutcome =
  | { status: "confirmed"; standing: OperatorCaptainStanding }
  | { status: "denied"; httpStatus: 401 | 403 }
  | { status: "conflict" | "rejected" | "unknown" };
export async function submitCaptainStanding(actorId: string, session: BrowserIdentitySession, change: OperatorCaptainStandingChange, signal: AbortSignal): Promise<CaptainReviewOutcome> {
  try {
    const receipt = await createBrowserCaptainReview(identityDevelopmentBrowserOrigin, dshDevelopmentBrowserOrigin, session).change(signal, actorId, change);
    return signal.aborted ? { status: "unknown" } : { status: "confirmed", standing: receipt.value };
  }
  catch (error) {
    return dshCommandRefusal("captain-standing", error, signal);
  }
}
