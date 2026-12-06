import { createBrowserActorNotifications, DshPublicError, isNotificationId } from "@bthwani/dsh";
import { type BrowserIdentitySession, createBrowserIdentitySession, IdentityClientError } from "@bthwani/identity";
import { createDirectCustomerOwner, ownerInvalid } from "../access/customer-owner-session.ts";
import { directCustomerOwnerOrigins } from "../access/customer-session-transport.web.ts";

/** A foreground visit admits one family, even when its actor is unchanged. */
export function createCustomerNotificationTransport() {
  const origins = directCustomerOwnerOrigins();
  const visit = createDirectCustomerOwner(createBrowserIdentitySession(origins.identity, "customer"));

  function owner(observed: BrowserIdentitySession) {
    return createBrowserActorNotifications(origins.identity, origins.dsh, observed);
  }

  function failure(error: unknown): never {
    if (error instanceof IdentityClientError &&
        ((error.status === 409 && error.code === "SESSION_CONTEXT_CHANGED") ||
         (error.status === 401 && error.code === "UNAUTHORIZED"))) {
      throw new DshPublicError(401, "UNAUTHORIZED");
    }
    throw error;
  }

  return {
    async read(signal: AbortSignal, actor?: string, after?: string) {
      if (after !== undefined && !isNotificationId(after)) throw ownerInvalid();
      try {
        const observed = await visit.acquireSession(signal, actor);
        return await owner(observed).list(signal, after, true);
      } catch (error) { return failure(error); }
    },
    async acknowledge(signal: AbortSignal, actor: string, id: string) {
      if (!isNotificationId(id) || typeof actor !== "string" || !actor) throw ownerInvalid();
      try {
        const observed = await visit.acquireSession(signal, actor);
        return await owner(observed).acknowledge(signal, id);
      } catch (error) { return failure(error); }
    },
  };
}
