import { type CaptainStanding, listActorNotifications, markActorNotificationRead, type PushDeviceRegistrationInput, registerCurrentActorPushDevice } from "@bthwani/dsh";
import { withVerifiedCaptainOwner } from "../access/admission-transport";
import type { CaptainSessionView } from "../access/captain-session";

export async function readCaptainNotifications(signal: AbortSignal, expected: CaptainStanding, session: CaptainSessionView,
  familyId: string | undefined, after?: string) {
  return withVerifiedCaptainOwner(signal, expected, session, familyId, false,
    (origin, bearer, actor, lifetime) => listActorNotifications(origin, bearer, actor, after, lifetime));
}
export async function acknowledgeCaptainNotification(signal: AbortSignal, expected: CaptainStanding, session: CaptainSessionView,
  familyId: string | undefined, id: string) {
  return withVerifiedCaptainOwner(signal, expected, session, familyId, true,
    (origin, bearer, actor, lifetime) => markActorNotificationRead(origin, bearer, actor, id, lifetime));
}
export async function registerCaptainPushDevice(signal: AbortSignal, expected: CaptainStanding, session: CaptainSessionView,
  familyId: string | undefined, input: PushDeviceRegistrationInput) {
  return withVerifiedCaptainOwner(signal, expected, session, familyId, true,
    (origin, bearer, actor, lifetime) =>
      registerCurrentActorPushDevice(origin, bearer, actor, "captain", `captain-${input.platform}-primary`, input, lifetime));
}
