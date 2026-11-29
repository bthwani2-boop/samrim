import { type CustomerCheckoutReviewInput, reviewCurrentCustomerCheckout } from "@bthwani/dsh";
import { isDevice } from "expo-device";
import { Platform } from "react-native";
import { withVerifiedNativeCustomerRead } from "../access/customer-session-transport";
import { checkoutOwnerOrigin, runCheckoutReview } from "./checkout-review-read";

export function readCheckoutReview(actor: string, store: string, input: CustomerCheckoutReviewInput, signal: AbortSignal) {
  return runCheckoutReview(actor, store, input, signal, async (submitted, lifetime) => {
    const origin = checkoutOwnerOrigin(Platform.OS, isDevice, process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_IDENTITY_ORIGIN,
      process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_DSH_ORIGIN);
    if (!origin) return { kind: "unavailable" };
    const result = await withVerifiedNativeCustomerRead(lifetime,
      bearer => reviewCurrentCustomerCheckout(origin, bearer, actor, store, submitted, lifetime), actor);
    lifetime.throwIfAborted();
    if (result.kind !== "ready") return result;
    return result.value.actorId === actor && result.expiresAt > Date.now()
      ? { kind: "ready", review: result.value } : { kind: "signed-out" };
  });
}
