import { type CustomerCheckoutReviewInput, parseCustomerCheckoutReview } from "@bthwani/dsh";
import { discardResponse, readBoundedJSON } from "@bthwani/http-json";
import { readCustomerAdmission } from "../access/customer-session-transport.web.ts";
import { type CheckoutReviewOwnerOutcome, parseCheckoutReviewConflict, runCheckoutReview } from "./checkout-review-read.ts";

export function readCheckoutReview(actor: string, store: string, input: CustomerCheckoutReviewInput, signal: AbortSignal) {
  return runCheckoutReview(actor, store, input, signal, async (submitted, lifetime) => {
    const before = await readCustomerAdmission(lifetime);
    lifetime.throwIfAborted();
    if (!before.enabled) return { kind: "unavailable" };
    if (before.session?.role !== "customer" || before.session.actorId !== actor ||
        !(Date.parse(before.session.sessionExpiresAt) > Date.now())) return { kind: "signed-out" };
    let outcome: CheckoutReviewOwnerOutcome = { kind: "unavailable" };
    try {
      const reply = await fetch("/api/customer-auth/checkout-review?storeId=" + encodeURIComponent(store), {
        method: "POST", credentials: "same-origin", redirect: "error", cache: "no-store", signal: lifetime,
        headers: { "Content-Type": "application/json", "X-Customer-Context": encodeURIComponent(actor) },
        body: JSON.stringify(submitted),
      });
      try {
        lifetime.throwIfAborted();
        if ((reply.status === 200 || reply.status === 409) && reply.headers.get("Cache-Control")?.toLowerCase() === "no-store") {
          const body = await readBoundedJSON(reply, { direction: "response", signal: lifetime, maxBytes: 32768, timeoutMs: 2000 });
          outcome = reply.status === 409 ? parseCheckoutReviewConflict(body)
            : { kind: "ready", review: parseCustomerCheckoutReview(body, store, actor, submitted) };
        }
      } finally { discardResponse(reply); }
    } catch {
      // A failed or malformed commerce exchange does not establish session loss.
      outcome = { kind: "unavailable" };
    }
    lifetime.throwIfAborted();
    const after = await readCustomerAdmission(lifetime);
    lifetime.throwIfAborted();
    if (!after.enabled) return { kind: "unavailable" };
    if (after.session?.role !== "customer" || after.session.actorId !== actor) return { kind: "signed-out" };
    const expiresAt = Math.min(Date.parse(before.session.sessionExpiresAt), Date.parse(after.session.sessionExpiresAt));
    return outcome.kind === "unavailable" ? outcome : { ...outcome, expiresAt };
  });
}
