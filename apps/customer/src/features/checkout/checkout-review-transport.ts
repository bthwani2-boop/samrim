import { type CustomerCheckoutReviewInput, isolatedNativeDshOrigin, reviewCurrentCustomerCheckout } from "@bthwani/dsh";
import { isDevice } from "expo-device";
import { Platform } from "react-native";
import { withVerifiedNativeCustomerRead } from "../access/customer-session-transport";
import { type CheckoutReviewOwnerOutcome, checkoutReviewFailure, runCheckoutReview } from "./checkout-review-read";

export function readCheckoutReview(actor: string, store: string, input: CustomerCheckoutReviewInput, signal: AbortSignal) {
  return runCheckoutReview(actor, store, input, signal, async (submitted, lifetime) => {
    const origin = isolatedNativeDshOrigin(Platform.OS, isDevice, process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_IDENTITY_ORIGIN,
      process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_DSH_ORIGIN);
    if (!origin) return { kind: "unavailable" };
    const result = await withVerifiedNativeCustomerRead(lifetime, async bearer => {
      // Preserve the Identity readback even if the commerce exchange fails.
      try {
        const review = await reviewCurrentCustomerCheckout(origin, bearer, actor, store, submitted, lifetime);
        return { actorId: review.actorId, outcome: { kind: "ready", review } as CheckoutReviewOwnerOutcome };
      } catch (error) {
        return { actorId: actor, outcome: checkoutReviewFailure(error) };
      }
    }, actor);
    lifetime.throwIfAborted();
    if (result.kind !== "ready") return result;
    const outcome = result.value.outcome;
    return outcome.kind === "unavailable" ? outcome : { ...outcome, expiresAt: result.expiresAt };
  });
}
