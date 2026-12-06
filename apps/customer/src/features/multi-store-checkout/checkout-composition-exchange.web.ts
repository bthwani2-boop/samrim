import { createBrowserCustomerCommerce } from "@bthwani/dsh";
import { IdentityClientError, identitySessionExpiryMilliseconds } from "@bthwani/identity";
import { directCustomerOwnerOrigins, directCustomerSession } from "../access/customer-session-transport.web.ts";
import { compositionOwnerFailure, createCompositionExchange } from "./checkout-composition-core.ts";

function sessionChanged(error: unknown) {
  return error instanceof IdentityClientError &&
    ((error.status === 409 && error.code === "SESSION_CONTEXT_CHANGED") ||
      (error.status === 401 && error.code === "UNAUTHORIZED"));
}

export const exchangeCheckoutComposition = createCompositionExchange(async (actor, operation, children, signal, dispatch, familyId) => {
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
    try {
      const result = children ? await owner.recordComposition(signal, operation, children, dispatch)
        : await owner.readComposition(signal, operation);
      signal.throwIfAborted();
      return { outcome: { kind: "recorded", receipt: result.value }, expiresAt: result.expiresAt };
    } catch (error) {
      signal.throwIfAborted();
      const after = await identity.observe(signal, family);
      signal.throwIfAborted();
      if (!after.enabled || after.renewalRequired) return { kind: "unavailable" };
      if (!after.session) return { kind: "signed-out" };
      const expiry = identitySessionExpiryMilliseconds(after.session.sessionExpiresAt);
      if (expiry === null || expiry <= Date.now()) return { kind: "signed-out" };
      return { outcome: compositionOwnerFailure(error), expiresAt: Math.min(initial, expiry) };
    }
  } catch (error) {
    signal.throwIfAborted();
    if (sessionChanged(error)) return { kind: "signed-out" };
    throw error;
  }
});
