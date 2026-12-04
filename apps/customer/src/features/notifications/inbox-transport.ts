import { isNotificationId, listActorNotifications, markActorNotificationRead } from "@bthwani/dsh";
import { isDevice } from "expo-device";
import { Platform } from "react-native";
import { createNativeCustomerOwner, ownerInvalid } from "../access/customer-owner-session";
import { readCustomerAdmission, withVerifiedNativeCustomerRead } from "../access/customer-session-transport";

const owner = createNativeCustomerOwner({
  configuration: () => ({
    platform: Platform.OS, isDevice,
    identityOrigin: process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_IDENTITY_ORIGIN,
    dshOrigin: process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_DSH_ORIGIN,
  }),
  readAdmission: readCustomerAdmission, withRead: withVerifiedNativeCustomerRead,
});

export function readNotifications(signal: AbortSignal, actor?: string, after?: string) {
  if (after !== undefined && !isNotificationId(after)) return Promise.reject(ownerInvalid());
  return owner.execute(signal, actor, false, (origin, bearer, current, lifetime) =>
    listActorNotifications(origin, bearer, current, after, lifetime, true));
}
export function acknowledgeNotification(signal: AbortSignal, actor: string, id: string) {
  if (!isNotificationId(id) || typeof actor !== "string" || !actor) return Promise.reject(ownerInvalid());
  return owner.execute(signal, actor, true, (origin, bearer, current, lifetime) =>
    markActorNotificationRead(origin, bearer, current, id, lifetime));
}
