import { checkoutCompositionMaxBytes, DshPublicError, parseCustomerCheckoutComposition } from "@bthwani/dsh";
import { discardResponse, readBoundedJSON } from "@bthwani/http-json";
import { readCustomerAdmission } from "../access/customer-session-transport.web.ts";
import { compositionOwnerFailure, compositionRoute, createCompositionExchange } from "./checkout-composition-core.ts";

export const exchangeCheckoutComposition = createCompositionExchange(async (actor, operation, children, signal, dispatch) => {
  const before = await readCustomerAdmission(signal);
  if (!before.enabled) return { kind: "unavailable" };
  if (before.session?.actorId !== actor || !(Date.parse(before.session.sessionExpiresAt) > Date.now())) return { kind: "signed-out" };
  async function read() {
    try {
      signal.throwIfAborted();
      if (children) dispatch();
      const response = await fetch(`${compositionRoute}?operationId=${operation}`, {
        method: children ? "POST" : "GET", credentials: "same-origin", redirect: "error", cache: "no-store", signal,
        headers: { "X-Customer-Context": encodeURIComponent(actor), ...(children ? { "Content-Type": "application/json" } : {}) },
        ...(children ? { body: JSON.stringify({ children }) } : {}),
      });
      try {
        if (response.headers.get("Cache-Control")?.toLowerCase() !== "no-store") return { kind: "unavailable" } as const;
        const body = await readBoundedJSON(response, { direction: "response", signal, maxBytes: checkoutCompositionMaxBytes, timeoutMs: 2000 });
        if (response.status === 200) return { kind: "recorded", receipt: parseCustomerCheckoutComposition(body, actor, operation) } as const;
        if (body && typeof body === "object" && Object.keys(body).length === 1 && "error" in body && typeof body.error === "string") {
          return compositionOwnerFailure(new DshPublicError(response.status, body.error));
        }
      } finally { discardResponse(response); }
    } catch { /* An unverified response cannot resolve a sent operation. */ }
    return { kind: "unavailable" } as const;
  }
  const outcome = await read();
  const after = await readCustomerAdmission(signal);
  if (!after.enabled) return { kind: "unavailable" };
  if (after.session?.actorId !== actor) return { kind: "signed-out" };
  return { outcome, expiresAt: Math.min(Date.parse(before.session.sessionExpiresAt), Date.parse(after.session.sessionExpiresAt)) };
});
