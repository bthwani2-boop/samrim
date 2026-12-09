import { type CaptainStanding, createBrowserActorNotifications, DshPublicError, type PushDeviceRegistrationInput, resolveDshBrowserOrigin } from "@bthwani/dsh";
import { resolveIdentityBrowserOrigin } from "@bthwani/identity";
import { withCurrentBrowserCaptain } from "../access/browser-standing-access.ts";
import type { CaptainSessionView } from "../access/captain-session.ts";

const identityOrigin = resolveIdentityBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN);
const dshOrigin = resolveDshBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN);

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
export async function registerCaptainPushDevice(_signal: AbortSignal, _expected: CaptainStanding, _session: CaptainSessionView,
  _familyId: string | undefined, _input: PushDeviceRegistrationInput) {
  throw new DshPublicError(503, "OWNER_UNAVAILABLE");
}
