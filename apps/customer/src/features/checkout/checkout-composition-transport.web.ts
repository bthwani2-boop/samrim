import { createBrowserCustomerCommerce, DshPublicError, resolveDshBrowserOrigin } from "@bthwani/dsh";
import { isIdentitySessionContextLost, resolveIdentityBrowserOrigin } from "@bthwani/identity";
import { readCustomerBrowserAdmission } from "../access/customer-session-transport.web.ts";
import { compositionOwnerFailure, createCompositionExchange } from "./checkout-composition-operation.ts";

export const exchangeCheckoutComposition = createCompositionExchange(async (actor, operation, children, signal, dispatch, familyId) => {
  if (!familyId) return { kind: "signed-out" };
  try {
    const before = await readCustomerBrowserAdmission(signal, actor, familyId, true);
    signal.throwIfAborted();
    const identityOrigin = resolveIdentityBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN);
    const dshOrigin = resolveDshBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN);
    const owner = createBrowserCustomerCommerce(identityOrigin, dshOrigin, before.session);
    try {
      const result = children ? await owner.recordComposition(signal, operation, children, dispatch)
        : await owner.readComposition(signal, operation);
      signal.throwIfAborted();
      return { outcome: { kind: "recorded", receipt: result.value }, expiresAt: result.expiresAt };
    } catch (error) {
      signal.throwIfAborted();
      if (isIdentitySessionContextLost(error)) return { kind: "signed-out" };
      if (!(error instanceof DshPublicError) || error.settledExpiresAt === undefined) return { kind: "unavailable" };
      return { outcome: compositionOwnerFailure(error), expiresAt: error.settledExpiresAt };
    }
  } catch (error) {
    signal.throwIfAborted();
    if (isIdentitySessionContextLost(error)) return { kind: "signed-out" };
    throw error;
  }
});
