import { readCurrentCustomerCheckoutComposition, recordCurrentCustomerCheckoutComposition } from "@bthwani/dsh";
import { isDevice } from "expo-device";
import { Platform } from "react-native";
import { withVerifiedNativeCustomerRead } from "../access/customer-session-transport";
import { checkoutOwnerOrigin } from "../checkout/checkout-review-read";
import { compositionOwnerFailure, createCompositionExchange } from "./checkout-composition-core";

export const exchangeCheckoutComposition = createCompositionExchange(async (actor, operation, children, signal, dispatch) => {
  const origin = checkoutOwnerOrigin(Platform.OS, isDevice, process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_IDENTITY_ORIGIN,
    process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_DSH_ORIGIN);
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
