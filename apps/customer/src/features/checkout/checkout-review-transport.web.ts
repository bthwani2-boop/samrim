import { type CustomerCheckoutReviewInput, createBrowserCustomerCommerce } from "@bthwani/dsh";
import { IdentityClientError, identitySessionExpiryMilliseconds } from "@bthwani/identity";
import { directCustomerOwnerOrigins, directCustomerSession } from "../access/customer-session-transport.web.ts";
import { checkoutReviewFailure, runCheckoutReview } from "./checkout-review-read.ts";

function denied(error: unknown) {
  return error instanceof IdentityClientError &&
    ((error.status === 409 && error.code === "SESSION_CONTEXT_CHANGED") ||
      (error.status === 401 && error.code === "UNAUTHORIZED"));
}

async function review(actor: string, familyId: string | undefined, store: string,
  submitted: CustomerCheckoutReviewInput, signal: AbortSignal) {
  if (!familyId) return { kind: "signed-out" } as const;
  const family = Object.freeze({ actorId: actor, familyId });
  const identity = directCustomerSession();
  try {
    const before = await identity.renew(signal, family);
    signal.throwIfAborted();
    if (!before.enabled) return { kind: "unavailable" } as const;
    if (!before.session || before.renewalRequired) return { kind: "signed-out" } as const;
    const initial = identitySessionExpiryMilliseconds(before.session.sessionExpiresAt);
    if (initial === null || initial <= Date.now()) return { kind: "signed-out" } as const;
    const { identity: identityOrigin, dsh } = directCustomerOwnerOrigins();
    try {
      const receipt = await createBrowserCustomerCommerce(identityOrigin, dsh, before.session).review(signal, store, submitted);
      signal.throwIfAborted();
      return { kind: "ready", review: receipt.value, expiresAt: receipt.expiresAt } as const;
    } catch (error) {
      const outcome = checkoutReviewFailure(error);
      signal.throwIfAborted();
      const after = await identity.observe(signal, family);
      signal.throwIfAborted();
      if (!after.enabled) return { kind: "unavailable" } as const;
      if (!after.session) return { kind: "signed-out" } as const;
      const expiry = identitySessionExpiryMilliseconds(after.session.sessionExpiresAt);
      if (expiry === null || expiry <= Date.now()) return { kind: "signed-out" } as const;
      if (after.renewalRequired || outcome.kind === "unavailable") return { kind: "unavailable" } as const;
      return { ...outcome, expiresAt: Math.min(initial, expiry) };
    }
  } catch (error) {
    signal.throwIfAborted();
    if (denied(error)) return { kind: "signed-out" } as const;
    throw error;
  }
}

export function readCheckoutReview(actor: string, store: string, input: CustomerCheckoutReviewInput, signal: AbortSignal, familyId?: string) {
  return runCheckoutReview(actor, store, input, signal, (submitted, lifetime) => review(actor, familyId, store, submitted, lifetime));
}
