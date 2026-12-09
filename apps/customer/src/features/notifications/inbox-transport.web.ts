import { createBrowserActorNotifications, DshPublicError, isNotificationId, type PushDeviceRegistrationInput, resolveDshBrowserOrigin } from "@bthwani/dsh";
import { type BrowserIdentitySession, createBrowserIdentitySession, resolveIdentityBrowserOrigin } from "@bthwani/identity";
import { createDirectCustomerOwner, ownerInvalid } from "../access/customer-owner-session.ts";

/** One foreground family and one bounded owner exchange per operation.
 * DSH owns the recipient, acknowledgement and its durable outcome. */
export function createCustomerNotificationTransport() {
  const identityOrigin = resolveIdentityBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN);
  const dshOrigin = resolveDshBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN);
  const visit = createDirectCustomerOwner(createBrowserIdentitySession(identityOrigin, "customer"));
  const owner = (observed: BrowserIdentitySession) =>
    createBrowserActorNotifications(identityOrigin, dshOrigin, observed);

  return {
    read(signal: AbortSignal, actor?: string, after?: string) {
      if (after !== undefined && !isNotificationId(after)) return Promise.reject(ownerInvalid());
      return visit.execute(signal, actor, false, (observed, lifetime) =>
        owner(observed).list(lifetime, after, true));
    },
    acknowledge(signal: AbortSignal, actor: string, id: string) {
      if (!isNotificationId(id) || typeof actor !== "string" || !actor) return Promise.reject(ownerInvalid());
      return visit.execute(signal, actor, true, (observed, lifetime, dispatch) =>
        owner(observed).acknowledge(lifetime, id, dispatch));
    },
    registerPushDevice(_signal: AbortSignal, _input: PushDeviceRegistrationInput) {
      return Promise.reject(new DshPublicError(503, "OWNER_UNAVAILABLE"));
    },
  };
}
