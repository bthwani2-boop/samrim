import { isNotificationId, listActorNotifications, markActorNotificationRead, type PushDeviceRegistrationInput, registerCurrentActorPushDevice } from "@bthwani/dsh";
import { createNativeCustomerOwner, ownerInvalid } from "../access/customer-owner-session";
import { readCustomerAdmission, withVerifiedNativeCustomerRead } from "../access/customer-session-transport";
import { customerOwnerConfiguration } from "../access/owner-configuration";

export function createCustomerNotificationTransport() {
  const owner = createNativeCustomerOwner({
    origin: customerOwnerConfiguration.nativeDshOrigin,
    readAdmission: readCustomerAdmission, withRead: withVerifiedNativeCustomerRead,
  });
  return {
    read(signal: AbortSignal, actor?: string, after?: string) {
      if (after !== undefined && !isNotificationId(after)) return Promise.reject(ownerInvalid());
      return owner.execute(signal, actor, false, (origin, bearer, current, lifetime) =>
        listActorNotifications(origin, bearer, current, after, lifetime, true));
    },
    acknowledge(signal: AbortSignal, actor: string, id: string) {
      if (!isNotificationId(id) || typeof actor !== "string" || !actor) return Promise.reject(ownerInvalid());
      return owner.execute(signal, actor, true, (origin, bearer, current, lifetime) =>
        markActorNotificationRead(origin, bearer, current, id, lifetime));
    },
    registerPushDevice(signal: AbortSignal, input: PushDeviceRegistrationInput) {
      return owner.execute(signal, undefined, true, (origin, bearer, current, lifetime) =>
        registerCurrentActorPushDevice(origin, bearer, current, "customer", `customer-${input.platform}-primary`, input, lifetime));
    },
  };
}
