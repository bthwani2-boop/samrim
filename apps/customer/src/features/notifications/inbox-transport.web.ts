import { createBrowserActorNotifications, DshPublicError, isNotificationId, parseNotificationPage, parseNotificationReadReceipt } from "@bthwani/dsh";
import { type BrowserIdentitySession, IdentityClientError } from "@bthwani/identity";
import { createWebCustomerOwner, ownerInvalid } from "../access/customer-owner-session.ts";
import { directCustomerOwnerOrigins, directCustomerSession, readCustomerAdmission, usesDirectCustomerSession } from "../access/customer-session-transport.web.ts";

function createTransitionInbox() {
  const owner = createWebCustomerOwner(readCustomerAdmission, "/api/customer-auth/notifications", 8192);
  return {
    read(signal: AbortSignal, actor?: string, after?: string) {
      if (after !== undefined && !isNotificationId(after)) return Promise.reject(ownerInvalid());
      const query = new URLSearchParams({ includeOrderReadiness: "1" });
      if (after !== undefined) query.set("after", after);
      return owner.execute(signal, actor, query, "GET", (value, current) => parseNotificationPage(value, current, after));
    },
    acknowledge(signal: AbortSignal, actor: string, id: string) {
      if (!isNotificationId(id) || typeof actor !== "string" || !actor) return Promise.reject(ownerInvalid());
      return owner.execute(signal, actor, new URLSearchParams({ eventId: id }), "POST",
        (value, current) => parseNotificationReadReceipt(value, current, id));
    },
  };
}

/** A visit may observe one browser family only. A replacement family, even
 * for the same actor, must open a new visit; no acknowledgement is dispatched
 * merely because an actor ID matches a previously visible inbox. */
function createDirectInbox() {
  let family: Readonly<{ actorId: string; familyId: string }> | undefined;
  const denied = () => new DshPublicError(401, "UNAUTHORIZED");

  async function session(signal: AbortSignal, expected?: string, mutation = false): Promise<BrowserIdentitySession> {
    signal.throwIfAborted();
    if (mutation && !family) throw denied();
    if (family && expected !== undefined && family.actorId !== expected) throw denied();
    const current = await directCustomerSession().renew(signal, family);
    signal.throwIfAborted();
    const observed = current.session;
    if (!current.enabled || current.renewalRequired || !observed || observed.role !== "customer" ||
        (expected !== undefined && observed.actorId !== expected) ||
        (family && (observed.actorId !== family.actorId || observed.familyId !== family.familyId))) throw denied();
    family ??= Object.freeze({ actorId: observed.actorId, familyId: observed.familyId });
    return observed;
  }

  function owner(observed: BrowserIdentitySession) {
    const origins = directCustomerOwnerOrigins();
    return createBrowserActorNotifications(origins.identity, origins.dsh, observed);
  }

  function failure(error: unknown): never {
    if (error instanceof IdentityClientError &&
        ((error.status === 409 && error.code === "SESSION_CONTEXT_CHANGED") ||
         (error.status === 401 && error.code === "UNAUTHORIZED"))) throw denied();
    throw error;
  }

  return {
    async read(signal: AbortSignal, actor?: string, after?: string) {
      if (after !== undefined && !isNotificationId(after)) throw ownerInvalid();
      try {
        const observed = await session(signal, actor);
        return await owner(observed).list(signal, after, true);
      } catch (error) { return failure(error); }
    },
    async acknowledge(signal: AbortSignal, actor: string, id: string) {
      if (!isNotificationId(id) || typeof actor !== "string" || !actor) throw ownerInvalid();
      try {
        const observed = await session(signal, actor, true);
        return await owner(observed).acknowledge(signal, id);
      } catch (error) { return failure(error); }
    },
  };
}

export function createCustomerNotificationTransport() {
  return usesDirectCustomerSession() ? createDirectInbox() : createTransitionInbox();
}
