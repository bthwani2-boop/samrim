import { browserDshOriginAdmitted, createBrowserCustomerCommerce, DshPublicError, resolveDshBrowserOrigin } from "@bthwani/dsh";
import { isIdentitySessionContextLost, resolveIdentityBrowserOrigin } from "@bthwani/identity";
import { readCustomerBrowserAdmission } from "../access/customer-session-transport.web.ts";
import { createCartDirectoryTransport } from "./cart-directory-operations.ts";

export const { isCartDirectoryConfigured, verifyCartDirectorySession, readVerifiedCartDirectory } = createCartDirectoryTransport(
  () => browserDshOriginAdmitted(resolveDshBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN)),
  readCustomerBrowserAdmission,
  async (before, after, signal, ensureCurrent) => {
    ensureCurrent();
    if (!before.familyId) throw new DshPublicError(401, "UNAUTHORIZED");
    const identityOrigin = resolveIdentityBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN);
    const dshOrigin = resolveDshBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN);
    try {
      const result = await createBrowserCustomerCommerce(identityOrigin, dshOrigin, { ...before, familyId: before.familyId }).listCarts(signal, after);
      ensureCurrent();
      return result;
    } catch (cause) {
      ensureCurrent();
      if (isIdentitySessionContextLost(cause)) throw new DshPublicError(401, "UNAUTHORIZED");
      throw cause;
    }
  },
);
