import { createBrowserCustomerCommerce, DshPublicError } from "@bthwani/dsh";
import { isIdentitySessionContextLost } from "@bthwani/identity";
import { customerBrowserOrigins } from "../access/browser-owner-configuration.ts";
import { readCustomerBrowserAdmission } from "../access/customer-session-transport.web.ts";
import { createCartDirectoryTransport } from "./cart-directory-operations.ts";

export const cartDirectoryConfigured = true;

export const { verifyCartDirectorySession, readVerifiedCartDirectory } = createCartDirectoryTransport("browser",
  async (signal, actor, familyId, renew) => {
    const state = await readCustomerBrowserAdmission(signal, actor, familyId, renew);
    return { enabled: state.enabled, session: state.renewalRequired ? null : state.session };
  },
  async (before, after, signal, ensureCurrent) => {
    ensureCurrent();
    if (!before.familyId) throw new DshPublicError(401, "UNAUTHORIZED");
    const owners = customerBrowserOrigins();
    try {
      const result = await createBrowserCustomerCommerce(owners.identity, owners.dsh, { ...before, familyId: before.familyId }).listCarts(signal, after);
      ensureCurrent();
      return result;
    } catch (cause) {
      ensureCurrent();
      if (isIdentitySessionContextLost(cause)) throw new DshPublicError(401, "UNAUTHORIZED");
      throw cause;
    }
  },
);
