import {
  acceptCurrentCaptainDispatchOffer,
  type CaptainStanding,
  declineCurrentCaptainDispatchOffer,
  getCurrentCaptainActiveAssignment,
  listCurrentCaptainDispatchOffers,
} from "@bthwani/dsh";
import type { withVerifiedCaptainOwner } from "../access/admission-transport";
import { type CaptainSessionView, captureCaptainSession } from "../access/captain-session.ts";
import type { CaptainDispatchClient } from "./dispatch-access.ts";

/** Native DSH dispatch client bound to the initiating verified Captain session. */
export function createNativeCaptainDispatchClient(
  session: CaptainSessionView,
  familyId: string | undefined,
  withOwner: typeof withVerifiedCaptainOwner,
): CaptainDispatchClient {
  const initiating = captureCaptainSession(session)?.session ?? null;
  return {
    getActiveAssignment(expected: CaptainStanding, signal: AbortSignal) {
      return withOwner(signal, expected, initiating, familyId, false, (dshOrigin, bearer, actor, lifetime) =>
        getCurrentCaptainActiveAssignment(dshOrigin, bearer, actor, lifetime),
      );
    },
    listOffers(expected: CaptainStanding, signal: AbortSignal) {
      return withOwner(signal, expected, initiating, familyId, false, (dshOrigin, bearer, actor, lifetime) =>
        listCurrentCaptainDispatchOffers(dshOrigin, bearer, actor, lifetime),
      );
    },
    acceptOffer(expected: CaptainStanding, offerId: string, assignmentId: string, operationId: string, signal: AbortSignal) {
      return withOwner(signal, expected, initiating, familyId, false, (dshOrigin, bearer, actor, lifetime) =>
        acceptCurrentCaptainDispatchOffer(dshOrigin, bearer, actor, offerId, assignmentId, operationId, lifetime),
      );
    },
    declineOffer(expected: CaptainStanding, offerId: string, operationId: string, signal: AbortSignal) {
      return withOwner(signal, expected, initiating, familyId, false, (dshOrigin, bearer, actor, lifetime) =>
        declineCurrentCaptainDispatchOffer(dshOrigin, bearer, actor, offerId, operationId, lifetime),
      );
    },
  };
}
