import { type CaptainStanding, createBrowserActorNotifications } from "@bthwani/dsh";
import { captainBrowserOwnerConfiguration } from "../access/browser-owner-configuration.ts";
import { withCurrentBrowserCaptain } from "../access/browser-standing-access.ts";
import type { CaptainSessionView } from "../access/captain-session.ts";

const { identityOrigin, dshOrigin } = captainBrowserOwnerConfiguration;

export async function readCaptainNotifications(signal: AbortSignal, expected: CaptainStanding, session: CaptainSessionView,
  familyId: string | undefined, after?: string) {
  return withCurrentBrowserCaptain(signal, expected, session, familyId, false,
    initiating => createBrowserActorNotifications(identityOrigin, dshOrigin, initiating).list(signal, after));
}
export async function acknowledgeCaptainNotification(signal: AbortSignal, expected: CaptainStanding, session: CaptainSessionView,
  familyId: string | undefined, id: string) {
  return withCurrentBrowserCaptain(signal, expected, session, familyId, true,
    initiating => createBrowserActorNotifications(identityOrigin, dshOrigin, initiating).acknowledge(signal, id));
}
