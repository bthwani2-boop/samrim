import { type CaptainStanding, listActorNotifications, markActorNotificationRead } from "@bthwani/dsh";
import { IdentityClientError } from "@bthwani/identity";
import { withVerifiedCaptainOwner } from "../access/admission-transport";
import type { CaptainSessionView } from "../access/captain-session";

function requireNative(session: CaptainSessionView, expected: CaptainStanding, familyId: string | undefined) {
  if (familyId !== undefined || session.actorId !== expected.actorId) throw new IdentityClientError(409, "CAPTAIN_CONTEXT_CHANGED");
}
export async function readCaptainNotifications(signal: AbortSignal, expected: CaptainStanding, session: CaptainSessionView,
  familyId: string | undefined, after?: string) {
  requireNative(session, expected, familyId);
  return withVerifiedCaptainOwner(signal, expected, false,
    (origin, bearer, actor, lifetime) => listActorNotifications(origin, bearer, actor, after, lifetime));
}
export async function acknowledgeCaptainNotification(signal: AbortSignal, expected: CaptainStanding, session: CaptainSessionView,
  familyId: string | undefined, id: string) {
  requireNative(session, expected, familyId);
  return withVerifiedCaptainOwner(signal, expected, true,
    (origin, bearer, actor, lifetime) => markActorNotificationRead(origin, bearer, actor, id, lifetime));
}
