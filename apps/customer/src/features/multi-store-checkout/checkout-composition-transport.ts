import { readCurrentCustomerCheckoutComposition, recordCurrentCustomerCheckoutComposition } from "@bthwani/dsh";
import { withVerifiedNativeCustomerRead } from "../access/customer-session-transport";
import { customerOwnerConfiguration } from "../access/owner-configuration";
import { compositionOwnerFailure, createCompositionExchange } from "./checkout-composition-operation";

export const exchangeCheckoutComposition = createCompositionExchange(async (actor, operation, children, signal, dispatch, familyId) => {
  if (familyId !== undefined) return { kind: "signed-out" };
  const origin = customerOwnerConfiguration.nativeDshOrigin;
  if (!origin) return { kind: "unavailable" };
  const verified = await withVerifiedNativeCustomerRead(signal, async bearer => {
    signal.throwIfAborted();
    if (children) dispatch();
    try {
      const receipt = children ? await recordCurrentCustomerCheckoutComposition(origin, bearer, actor, operation, children, signal)
        : await readCurrentCustomerCheckoutComposition(origin, bearer, actor, operation, signal);
      return { actorId: actor, outcome: { kind: "recorded", receipt } as const };
    } catch (error) { return { actorId: actor, outcome: compositionOwnerFailure(error) }; }
  }, actor);
  return verified.kind === "ready" ? { outcome: verified.value.outcome, expiresAt: verified.expiresAt } : verified;
});
