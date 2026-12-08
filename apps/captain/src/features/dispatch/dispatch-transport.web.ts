import { type CaptainStanding, createBrowserCaptainDispatch, resolveDshBrowserOrigin } from "@bthwani/dsh";
import { resolveIdentityBrowserOrigin } from "@bthwani/identity";
import { withCurrentBrowserCaptain } from "../access/browser-standing-access.ts";
import { type CaptainSessionView, captureCaptainSession } from "../access/captain-session.ts";
import type { CaptainDispatchClient } from "./dispatch-access.ts";

const identityOrigin = resolveIdentityBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN);
const dshOrigin = resolveDshBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN);

export function createCaptainDispatchClient(session: CaptainSessionView, familyId: string | undefined): CaptainDispatchClient {
  const original = captureCaptainSession(session)?.session ?? null;
  return {
    getActiveAssignment(expected: CaptainStanding, signal: AbortSignal) {
      return withCurrentBrowserCaptain(signal, expected, original, familyId, false, initiating =>
        createBrowserCaptainDispatch(identityOrigin, dshOrigin, initiating).getActiveAssignment(signal),
      );
    },
    listOffers(expected: CaptainStanding, signal: AbortSignal) {
      return withCurrentBrowserCaptain(signal, expected, original, familyId, false, initiating =>
        createBrowserCaptainDispatch(identityOrigin, dshOrigin, initiating).listOffers(signal),
      );
    },
    acceptOffer(expected: CaptainStanding, offerId: string, assignmentId: string, operationId: string, signal: AbortSignal) {
      return withCurrentBrowserCaptain(signal, expected, original, familyId, false, initiating =>
        createBrowserCaptainDispatch(identityOrigin, dshOrigin, initiating).acceptOffer(signal, offerId, assignmentId, operationId),
      );
    },
    declineOffer(expected: CaptainStanding, offerId: string, operationId: string, signal: AbortSignal) {
      return withCurrentBrowserCaptain(signal, expected, original, familyId, false, initiating =>
        createBrowserCaptainDispatch(identityOrigin, dshOrigin, initiating).declineOffer(signal, offerId, operationId),
      );
    },
  };
}
