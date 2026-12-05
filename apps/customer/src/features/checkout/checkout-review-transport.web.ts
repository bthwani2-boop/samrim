import { createBrowserCustomerCommerce, type CustomerCheckoutReviewInput, parseCustomerCheckoutReview } from "@bthwani/dsh";
import { discardResponse, readBoundedJSON } from "@bthwani/http-json";
import { IdentityClientError, identitySessionExpiryMilliseconds } from "@bthwani/identity";
import { directCustomerOwnerOrigins, directCustomerSession, readCustomerAdmission, usesDirectCustomerSession } from "../access/customer-session-transport.web.ts";
import { checkoutReviewFailure, type CheckoutReviewOwnerOutcome, parseCheckoutReviewConflict, runCheckoutReview } from "./checkout-review-read.ts";

function denied(error: unknown) {
  return error instanceof IdentityClientError &&
    ((error.status === 409 && error.code === "SESSION_CONTEXT_CHANGED") ||
      (error.status === 401 && error.code === "UNAUTHORIZED"));
}

// Review is a read of the authoritative quote, not a payment or order command.
// An already visible cart must never renew or review another browser family.
async function directReview(actor: string, familyId: string | undefined, store: string,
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
    let outcome: CheckoutReviewOwnerOutcome;
    let expiresAt = initial;
    try {
      const receipt = await createBrowserCustomerCommerce(identityOrigin, dsh, before.session).review(signal, store, submitted);
      outcome = { kind: "ready", review: receipt.value };
      expiresAt = Math.min(expiresAt, receipt.expiresAt);
    } catch (error) {
      outcome = checkoutReviewFailure(error);
    }
    signal.throwIfAborted();
    const after = await identity.observe(signal, family);
    signal.throwIfAborted();
    if (!after.enabled) return { kind: "unavailable" } as const;
    if (!after.session) return { kind: "signed-out" } as const;
    const expiry = identitySessionExpiryMilliseconds(after.session.sessionExpiresAt);
    if (expiry === null || expiry <= Date.now()) return { kind: "signed-out" } as const;
    if (after.renewalRequired || outcome.kind === "unavailable") return { kind: "unavailable" } as const;
    return { ...outcome, expiresAt: Math.min(expiresAt, expiry) };
  } catch (error) {
    signal.throwIfAborted();
    if (denied(error)) return { kind: "signed-out" } as const;
    throw error;
  }
}

// Retain the existing isolated transition origin until the remaining address,
// session and checkout consumers have transferred. Never fall back to it.
async function transitionReview(actor: string, store: string, submitted: CustomerCheckoutReviewInput, signal: AbortSignal) {
  const before = await readCustomerAdmission(signal);
  signal.throwIfAborted();
  if (!before.enabled) return { kind: "unavailable" } as const;
  if (before.session?.role !== "customer" || before.session.actorId !== actor ||
      !(Date.parse(before.session.sessionExpiresAt) > Date.now())) return { kind: "signed-out" } as const;
  let outcome: CheckoutReviewOwnerOutcome = { kind: "unavailable" };
  try {
    const reply = await fetch("/api/customer-auth/checkout-review?storeId=" + encodeURIComponent(store), {
      method: "POST", credentials: "same-origin", redirect: "error", cache: "no-store", signal,
      headers: { "Content-Type": "application/json", "X-Customer-Context": encodeURIComponent(actor) },
      body: JSON.stringify(submitted),
    });
    try {
      signal.throwIfAborted();
      if ((reply.status === 200 || reply.status === 409) && reply.headers.get("Cache-Control")?.toLowerCase() === "no-store") {
        const body = await readBoundedJSON(reply, { direction: "response", signal, maxBytes: 32768, timeoutMs: 2000 });
        outcome = reply.status === 409 ? parseCheckoutReviewConflict(body)
          : { kind: "ready", review: parseCustomerCheckoutReview(body, store, actor, submitted) };
      }
    } finally { discardResponse(reply); }
  } catch {
    // A failed or malformed commerce exchange does not establish session loss.
    outcome = { kind: "unavailable" };
  }
  signal.throwIfAborted();
  const after = await readCustomerAdmission(signal);
  signal.throwIfAborted();
  if (!after.enabled) return { kind: "unavailable" } as const;
  if (after.session?.role !== "customer" || after.session.actorId !== actor) return { kind: "signed-out" } as const;
  const expiresAt = Math.min(Date.parse(before.session.sessionExpiresAt), Date.parse(after.session.sessionExpiresAt));
  return outcome.kind === "unavailable" ? outcome : { ...outcome, expiresAt };
}

export function readCheckoutReview(actor: string, store: string, input: CustomerCheckoutReviewInput, signal: AbortSignal, familyId?: string) {
  return runCheckoutReview(actor, store, input, signal, (submitted, lifetime) => {
    if (usesDirectCustomerSession()) return directReview(actor, familyId, store, submitted, lifetime);
    if (familyId !== undefined) return Promise.resolve({ kind: "signed-out" });
    return transitionReview(actor, store, submitted, lifetime);
  });
}
