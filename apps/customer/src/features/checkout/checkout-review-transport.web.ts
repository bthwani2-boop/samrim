import { type CustomerCheckoutReviewInput, createBrowserCustomerCommerce } from "@bthwani/dsh";
import { isIdentitySessionContextLost } from "@bthwani/identity";
import { customerBrowserOrigins } from "../access/browser-owner-configuration.ts";
import { readCustomerBrowserAdmission } from "../access/customer-session-transport.web.ts";
import { checkoutReviewFailure, runCheckoutReview } from "./checkout-review-read.ts";

async function review(actor: string, familyId: string | undefined, store: string,
  submitted: CustomerCheckoutReviewInput, signal: AbortSignal) {
  if (!familyId) return { kind: "signed-out" } as const;
  try {
    const before = await readCustomerBrowserAdmission(signal, actor, familyId, true);
    signal.throwIfAborted();
    if (!before.enabled) return { kind: "unavailable" } as const;
    if (!before.session || before.renewalRequired) return { kind: "signed-out" } as const;
    const initial = before.expiresAt;
    const { identity: identityOrigin, dsh } = customerBrowserOrigins();
    try {
      const receipt = await createBrowserCustomerCommerce(identityOrigin, dsh, before.session).review(signal, store, submitted);
      signal.throwIfAborted();
      return { kind: "ready", review: receipt.value, expiresAt: receipt.expiresAt } as const;
    } catch (error) {
      const outcome = checkoutReviewFailure(error);
      signal.throwIfAborted();
      const after = await readCustomerBrowserAdmission(signal, actor, familyId);
      signal.throwIfAborted();
      if (!after.enabled) return { kind: "unavailable" } as const;
      if (!after.session) return { kind: "signed-out" } as const;
      const expiry = after.expiresAt;
      if (after.renewalRequired || outcome.kind === "unavailable") return { kind: "unavailable" } as const;
      return { ...outcome, expiresAt: Math.min(initial, expiry) };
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
