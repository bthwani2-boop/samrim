import { checkoutCompositionMaxBytes, createBrowserCustomerCommerce, DshPublicError, parseCustomerCheckoutComposition } from "@bthwani/dsh";
import { discardResponse, readBoundedJSON } from "@bthwani/http-json";
import { IdentityClientError, identitySessionExpiryMilliseconds } from "@bthwani/identity";
import { directCustomerOwnerOrigins, directCustomerSession, readCustomerAdmission, usesDirectCustomerSession } from "../access/customer-session-transport.web.ts";
import { compositionOwnerFailure, compositionRoute, createCompositionExchange } from "./checkout-composition-core.ts";

function sessionChanged(error: unknown) {
  return error instanceof IdentityClientError &&
    ((error.status === 409 && error.code === "SESSION_CONTEXT_CHANGED") ||
      (error.status === 401 && error.code === "UNAUTHORIZED"));
}

export const exchangeCheckoutComposition = createCompositionExchange(async (actor, operation, children, signal, dispatch, familyId) => {
  if (usesDirectCustomerSession()) {
    if (!familyId) return { kind: "signed-out" };
    const family = Object.freeze({ actorId: actor, familyId });
    const identity = directCustomerSession();
    try {
      const before = await identity.renew(signal, family);
      signal.throwIfAborted();
      if (!before.enabled) return { kind: "unavailable" };
      if (!before.session || before.renewalRequired) return { kind: "signed-out" };
      const initial = identitySessionExpiryMilliseconds(before.session.sessionExpiresAt);
      if (initial === null || initial <= Date.now()) return { kind: "signed-out" };
      const origins = directCustomerOwnerOrigins();
      const owner = createBrowserCustomerCommerce(origins.identity, origins.dsh, before.session);
      let outcome;
      let expiresAt = initial;
      try {
        const result = children ? await owner.recordComposition(signal, operation, children, dispatch)
          : await owner.readComposition(signal, operation);
        outcome = { kind: "recorded", receipt: result.value } as const;
        expiresAt = Math.min(expiresAt, result.expiresAt);
      } catch (error) { outcome = compositionOwnerFailure(error); }
      signal.throwIfAborted();
      const after = await identity.observe(signal, family);
      signal.throwIfAborted();
      if (!after.enabled || after.renewalRequired) return { kind: "unavailable" };
      if (!after.session) return { kind: "signed-out" };
      const expiry = identitySessionExpiryMilliseconds(after.session.sessionExpiresAt);
      if (expiry === null || expiry <= Date.now()) return { kind: "signed-out" };
      return { outcome, expiresAt: Math.min(expiresAt, expiry) };
    } catch (error) {
      signal.throwIfAborted();
      if (sessionChanged(error)) return { kind: "signed-out" };
      throw error;
    }
  }
  // The still-admitted isolated transition origin has no browser family.
  // Never route a direct family through an application credential relay.
  if (familyId !== undefined) return { kind: "signed-out" };
  const before = await readCustomerAdmission(signal);
  if (!before.enabled) return { kind: "unavailable" };
  if (before.session?.role !== "customer" || before.session.actorId !== actor ||
      !(Date.parse(before.session.sessionExpiresAt) > Date.now())) return { kind: "signed-out" };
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
  signal.throwIfAborted();
  const after = await readCustomerAdmission(signal);
  if (!after.enabled) return { kind: "unavailable" };
  if (after.session?.role !== "customer" || after.session.actorId !== actor) return { kind: "signed-out" };
  return { outcome, expiresAt: Math.min(Date.parse(before.session.sessionExpiresAt), Date.parse(after.session.sessionExpiresAt)) };
});
