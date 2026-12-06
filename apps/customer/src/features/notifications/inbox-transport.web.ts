import { createBrowserActorNotifications, isNotificationId } from "@bthwani/dsh";
import { type BrowserIdentitySession, createBrowserIdentitySession } from "@bthwani/identity";
import { createDirectCustomerOwner, ownerInvalid } from "../access/customer-owner-session.ts";
import { directCustomerOwnerOrigins } from "../access/customer-session-transport.web.ts";

/** One foreground family and one bounded owner exchange per operation.
 * DSH owns the recipient, acknowledgement and its durable outcome. */
export function createCustomerNotificationTransport() {
  const origins = directCustomerOwnerOrigins();
  const visit = createDirectCustomerOwner(createBrowserIdentitySession(origins.identity, "customer"));
  const owner = (observed: BrowserIdentitySession) =>
    createBrowserActorNotifications(origins.identity, origins.dsh, observed);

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
  };
}
