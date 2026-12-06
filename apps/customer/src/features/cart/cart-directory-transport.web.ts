import { createBrowserCustomerCommerce, DshPublicError } from "@bthwani/dsh";
import { IdentityClientError } from "@bthwani/identity";
import { directCustomerOwnerOrigins, directCustomerSession } from "../access/customer-session-transport.web.ts";
import { createCartDirectoryTransport } from "./cart-directory-session.ts";

export const cartDirectoryConfigured = true;

export const { verifyCartDirectorySession, readVerifiedCartDirectory } = createCartDirectoryTransport(
  async (signal, actor, familyId, renew) => {
    if ((actor === undefined) !== (familyId === undefined)) throw new DshPublicError(401, "UNAUTHORIZED");
    const expected = actor !== undefined && familyId !== undefined ? { actorId: actor, familyId } : undefined;
    const identity = directCustomerSession();
    const state = renew ? await identity.renew(signal, expected) : await identity.observe(signal, expected);
    return { enabled: state.enabled, session: state.renewalRequired ? null : state.session };
  },
  async (before, after, signal, _verify, ensureCurrent) => {
    ensureCurrent();
    if (!before.familyId) throw new DshPublicError(401, "UNAUTHORIZED");
    const owners = directCustomerOwnerOrigins();
    try {
      const result = await createBrowserCustomerCommerce(owners.identity, owners.dsh, { ...before, familyId: before.familyId }).listCarts(signal, after);
      ensureCurrent();
      return result;
    } catch (cause) {
      ensureCurrent();
      if (cause instanceof IdentityClientError &&
          ((cause.status === 409 && cause.code === "SESSION_CONTEXT_CHANGED") ||
           (cause.status === 401 && cause.code === "UNAUTHORIZED"))) throw new DshPublicError(401, "UNAUTHORIZED");
      throw cause;
    }
  },
);
