import { type CustomerCheckoutReviewInput, parseCustomerCheckoutReview } from "@bthwani/dsh";
import { discardResponse, readBoundedJSON } from "@bthwani/http-json";
import { readCustomerAdmission } from "../access/customer-session-transport.web.ts";
import { runCheckoutReview } from "./checkout-review-read.ts";

export function readCheckoutReview(actor: string, store: string, input: CustomerCheckoutReviewInput, signal: AbortSignal) {
  return runCheckoutReview(actor, store, input, signal, async (submitted, lifetime) => {
    const before = await readCustomerAdmission(lifetime);
    lifetime.throwIfAborted();
    if (!before.enabled) return { kind: "unavailable" };
    if (before.session?.role !== "customer" || before.session.actorId !== actor ||
        !(Date.parse(before.session.sessionExpiresAt) > Date.now())) return { kind: "signed-out" };
    const reply = await fetch("/api/customer-auth/checkout-review?storeId=" + encodeURIComponent(store), {
      method: "POST", credentials: "same-origin", redirect: "error", cache: "no-store", signal: lifetime,
      headers: { "Content-Type": "application/json", "X-Customer-Context": encodeURIComponent(actor) },
      body: JSON.stringify(submitted),
    });
    try {
      lifetime.throwIfAborted();
      if (reply.headers.get("Cache-Control")?.toLowerCase() !== "no-store") return { kind: "unavailable" };
      if (reply.status === 401 || reply.status === 403) return { kind: "signed-out" };
      if (reply.status !== 200) return { kind: "unavailable" };
      const body = await readBoundedJSON(reply, { direction: "response", signal: lifetime, maxBytes: 32768, timeoutMs: 2000 });
      lifetime.throwIfAborted();
      const review = parseCustomerCheckoutReview(body, store, actor, submitted);
      const after = await readCustomerAdmission(lifetime);
      lifetime.throwIfAborted();
      if (!after.enabled) return { kind: "unavailable" };
      if (after.session?.role !== "customer" || after.session.actorId !== actor ||
          !(Math.min(Date.parse(before.session.sessionExpiresAt), Date.parse(after.session.sessionExpiresAt)) > Date.now())) return { kind: "signed-out" };
      return { kind: "ready", review };
    } finally { discardResponse(reply); }
  });
}
