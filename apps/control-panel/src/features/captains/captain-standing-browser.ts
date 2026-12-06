import { type CaptainStandingStatus,
  createBrowserCaptainReview, DshPublicError, isCaptainStandingActorId, type OperatorCaptainStanding, type OperatorCaptainStandingChange, operatorCaptainStandingChangeFrom } from "@bthwani/dsh";
import { type BrowserIdentitySession, IdentityClientError, isIdentityActorId } from "@bthwani/identity";
import { createPendingCommandRecovery } from "../command-recovery/pending-command.ts";
import { operatorOwnerOrigins } from "../session/operator-topology.ts";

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
    const receipt = await createBrowserCaptainReview(operatorOwnerOrigins.identity, operatorOwnerOrigins.dsh, session).change(signal, actorId, change);
    return signal.aborted ? { status: "unknown" } : { status: "confirmed", standing: receipt.value };
  }
  catch (error) {
    if (error instanceof DshPublicError || error instanceof IdentityClientError) {
      if ((error.status === 401 && ["UNAUTHORIZED", "UNAUTHENTICATED"].includes(error.code)) || (error.status === 403 && error.code === "FORBIDDEN")) return { status: "denied", httpStatus: error.status };
      if (error.status === 400 && error.code === "INVALID_REQUEST") return { status: "rejected" };
      if (error.status === 409 && error.code === "CAPTAIN_STANDING_VERSION_CONFLICT") return { status: "conflict" };
    }
    return { status: "unknown" };
  }
}
