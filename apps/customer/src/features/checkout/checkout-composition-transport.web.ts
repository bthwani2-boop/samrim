import { createBrowserCustomerCommerce, DshPublicError } from "@bthwani/dsh";
import { isIdentitySessionContextLost } from "@bthwani/identity";
import { customerBrowserOrigins } from "../access/browser-owner-configuration.ts";
import { readCustomerBrowserAdmission } from "../access/customer-session-transport.web.ts";
import { compositionOwnerFailure, createCompositionExchange } from "./checkout-composition-operation.ts";

export const exchangeCheckoutComposition = createCompositionExchange(async (actor, operation, children, signal, dispatch, familyId) => {
  if (!familyId) return { kind: "signed-out" };
  try {
    const before = await readCustomerBrowserAdmission(signal, actor, familyId, true);
    signal.throwIfAborted();
    if (!before.enabled) return { kind: "unavailable" };
    if (!before.session || before.renewalRequired) return { kind: "signed-out" };
    const origins = customerBrowserOrigins();
    const owner = createBrowserCustomerCommerce(origins.identity, origins.dsh, before.session);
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
