import { type CaptainStandingStatus,
  createBrowserCaptainReview, DshPublicError, isCaptainStandingActorId, type OperatorCaptainStanding, type OperatorCaptainStandingChange, type OperatorCaptainStandingPage,operatorCaptainStandingChangeFrom } from "@bthwani/dsh";
import { type BrowserIdentitySession, IdentityClientError } from "@bthwani/identity";
import { operatorOwnerOrigins } from "../session/operator-browser-session.ts";

export const captainStatusLabels: Readonly<Record<CaptainStandingStatus, string>> = {
  PENDING: "بانتظار المراجعة",
  APPROVED: "معتمد",
  SUSPENDED: "موقوف",
  REVOKED: "ملغى",
};
const owner = (session: BrowserIdentitySession) => createBrowserCaptainReview(operatorOwnerOrigins.identity, operatorOwnerOrigins.dsh, session);
export function captainProfilePath(actorId: unknown): string | undefined {
  return isCaptainStandingActorId(actorId) ? "/captains/" + encodeURIComponent(actorId) : undefined;
}
export async function readCaptainPage(status: CaptainStandingStatus, cursor: string | undefined, session: BrowserIdentitySession, signal: AbortSignal): Promise<OperatorCaptainStandingPage> {
  return (await owner(session).list(signal, { status, limit: 20, ...(cursor === undefined ? {} : { cursor }) })).value;
}
export async function readCaptainStanding(actorId: string, session: BrowserIdentitySession, signal: AbortSignal): Promise<OperatorCaptainStanding> {
  return (await owner(session).detail(signal, actorId)).value;
}
type CaptainReviewOutcome =
  | { status: "confirmed"; standing: OperatorCaptainStanding }
  | { status: "denied"; httpStatus: 401 | 403 }
  | { status: "conflict" | "rejected" | "unknown" };
export async function submitCaptainStanding(actorId: string, session: BrowserIdentitySession, change: OperatorCaptainStandingChange, signal: AbortSignal): Promise<CaptainReviewOutcome> {
  const submitted = operatorCaptainStandingChangeFrom(change);
  if (!isCaptainStandingActorId(actorId) || !submitted) return { status: "rejected" };
  try { return { status: "confirmed", standing: (await owner(session).change(signal, actorId, submitted)).value }; }
  catch (error) {
    if (error instanceof DshPublicError || error instanceof IdentityClientError) {
      if ((error.status === 401 && ["UNAUTHORIZED", "UNAUTHENTICATED"].includes(error.code)) || (error.status === 403 && error.code === "FORBIDDEN")) return { status: "denied", httpStatus: error.status };
      if (error.status === 400 && error.code === "INVALID_REQUEST") return { status: "rejected" };
      if (error.status === 409 && error.code === "CAPTAIN_STANDING_VERSION_CONFLICT") return { status: "conflict" };
    }
    return { status: "unknown" };
  }
}
