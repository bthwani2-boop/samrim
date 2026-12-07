import { type CustomerCheckoutReviewInput, createBrowserCustomerCommerce, DshPublicError, resolveDshBrowserOrigin } from "@bthwani/dsh";
import { isIdentitySessionContextLost, resolveIdentityBrowserOrigin } from "@bthwani/identity";
import { readCustomerBrowserAdmission } from "../access/customer-session-transport.web.ts";
import { checkoutReviewFailure, runCheckoutReview } from "./checkout-review-read.ts";

async function review(actor: string, familyId: string | undefined, store: string,
  submitted: CustomerCheckoutReviewInput, signal: AbortSignal) {
  if (!familyId) return { kind: "signed-out" } as const;
  try {
    const before = await readCustomerBrowserAdmission(signal, actor, familyId, true);
    signal.throwIfAborted();
    const identityOrigin = resolveIdentityBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN);
    const dsh = resolveDshBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN);
    try {
      const receipt = await createBrowserCustomerCommerce(identityOrigin, dsh, before.session).review(signal, store, submitted);
      signal.throwIfAborted();
      return { kind: "ready", review: receipt.value, expiresAt: receipt.expiresAt } as const;
    } catch (error) {
      signal.throwIfAborted();
      if (isIdentitySessionContextLost(error)) return { kind: "signed-out" } as const;
      const outcome = checkoutReviewFailure(error);
      if (outcome.kind === "unavailable" || !(error instanceof DshPublicError) ||
          error.settledExpiresAt === undefined) return { kind: "unavailable" } as const;
      return { ...outcome, expiresAt: error.settledExpiresAt };
    }
  } catch (error) {
    signal.throwIfAborted();
    if (isIdentitySessionContextLost(error)) return { kind: "signed-out" } as const;
    throw error;
  }
}

export function readCheckoutReview(actor: string, store: string, input: CustomerCheckoutReviewInput, signal: AbortSignal, familyId?: string) {
  return runCheckoutReview(actor, store, input, signal, (submitted, lifetime) => review(actor, familyId, store, submitted, lifetime));
}
