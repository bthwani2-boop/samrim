import { createBrowserCustomerCommerce } from "@bthwani/dsh";
import { IdentityClientError, identitySessionExpiryMilliseconds } from "@bthwani/identity";
import { directCustomerOwnerOrigins, directCustomerSession } from "../access/customer-session-transport.web.ts";
import { createCheckoutIntentTransport, intentFailure } from "./checkout-intent-transport-core.ts";

function sessionChanged(error: unknown) {
  return error instanceof IdentityClientError &&
    ((error.status === 409 && error.code === "SESSION_CONTEXT_CHANGED") ||
      (error.status === 401 && error.code === "UNAUTHORIZED"));
}

export const { recordCheckoutIntent, readCheckoutIntent, listCheckoutIntents } = createCheckoutIntentTransport(async (actor, store, operation, input, signal, dispatch, directory, familyId) => {
  const expected = directory ? directory.familyId : familyId;
  if (!expected) return { kind: "signed-out" };
  const family = Object.freeze({ actorId: actor, familyId: expected });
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
      if (directory) {
        const result = await owner.listIntents(signal, store, directory.after);
        return { outcome: { kind: "directory", page: result.value }, expiresAt: result.expiresAt };
      }
      const result = input === undefined ? await owner.readIntent(signal, store, operation)
        : await owner.recordIntent(signal, store, operation, input, dispatch);
      return { outcome: { kind: "recorded", receipt: result.value }, expiresAt: result.expiresAt };
    } catch (error) {
      signal.throwIfAborted();
      const after = await identity.observe(signal, family);
      signal.throwIfAborted();
      if (!after.enabled || after.renewalRequired) return { kind: "unavailable" };
      if (!after.session) return { kind: "signed-out" };
      const expiry = identitySessionExpiryMilliseconds(after.session.sessionExpiresAt);
      if (expiry === null || expiry <= Date.now()) return { kind: "signed-out" };
      return { outcome: intentFailure(error), expiresAt: Math.min(initial, expiry) };
    }
  } catch (error) {
    signal.throwIfAborted();
    if (sessionChanged(error)) return { kind: "signed-out" };
    throw error;
  }
});
