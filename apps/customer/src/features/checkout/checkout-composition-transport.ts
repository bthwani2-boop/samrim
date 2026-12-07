import { readCurrentCustomerCheckoutComposition, recordCurrentCustomerCheckoutComposition } from "@bthwani/dsh";
import { withVerifiedNativeCustomerRead } from "../access/customer-session-transport";
import { customerOwnerConfiguration } from "../access/owner-configuration";
import { compositionOwnerFailure, createCompositionExchange } from "./checkout-composition-operation";

export const exchangeCheckoutComposition = createCompositionExchange(async (actor, operation, children, signal, dispatch, familyId) => {
  if (familyId !== undefined) return { kind: "signed-out" };
  const origin = customerOwnerConfiguration.nativeDshOrigin;
  if (!origin) return { kind: "unavailable" };
  const verified = await withVerifiedNativeCustomerRead(signal, bearer => {
    signal.throwIfAborted();
    if (children) dispatch();
    return children ? recordCurrentCustomerCheckoutComposition(origin, bearer, actor, operation, children, signal)
      : readCurrentCustomerCheckoutComposition(origin, bearer, actor, operation, signal);
  }, actor);
  if (verified.kind === "settled-error") return { outcome: compositionOwnerFailure(verified.error), expiresAt: verified.expiresAt };
  return verified.kind === "ready" ? { outcome: { kind: "recorded", receipt: verified.value }, expiresAt: verified.expiresAt } : verified;
});
