import { createBrowserCustomerCommerce, customerCheckoutIntentPageMaxBytes, DshPublicError, parseCustomerCheckoutIntentPage, parseCustomerCheckoutIntentReceipt } from "@bthwani/dsh";
import { discardResponse, readBoundedJSON } from "@bthwani/http-json";
import { IdentityClientError, identitySessionExpiryMilliseconds } from "@bthwani/identity";
import { directCustomerOwnerOrigins, directCustomerSession, readCustomerAdmission, usesDirectCustomerSession } from "../access/customer-session-transport.web.ts";
import { createCheckoutIntentTransport, intentFailure } from "./checkout-intent-transport-core.ts";

function sessionChanged(error: unknown) {
  return error instanceof IdentityClientError &&
    ((error.status === 409 && error.code === "SESSION_CONTEXT_CHANGED") ||
      (error.status === 401 && error.code === "UNAUTHORIZED"));
}

export const { recordCheckoutIntent, readCheckoutIntent, listCheckoutIntents } = createCheckoutIntentTransport(async (actor, store, operation, input, signal, dispatch, directory, familyId) => {
  const expected = directory ? directory.familyId : familyId;
  if (usesDirectCustomerSession()) {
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
        // A failed owner exchange is not proof of session loss. Reconcile only
        // the initiating family, without renewing the replacement.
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
  }

  // Only the isolated transition origin uses the application relay. A direct
  // session family cannot be transferred to the old credential boundary.
  if (expected !== undefined) return { kind: "signed-out" };
  const before = await readCustomerAdmission(signal);
  if (!before.enabled) return { kind: "unavailable" };
  if (before.session?.role !== "customer" || before.session.actorId !== actor ||
      !(Date.parse(before.session.sessionExpiresAt) > Date.now())) return { kind: "signed-out" };
  const exchange = async () => {
    try {
      signal.throwIfAborted();
      if (input !== undefined) dispatch();
      const response = await fetch("/api/customer-auth/checkout-intent?" + new URLSearchParams(directory ? { storeId: store, ...(directory.after === undefined ? {} : { after: directory.after }) } : { storeId: store, operationId: operation }), {
        method: input === undefined ? "GET" : "POST", credentials: "same-origin", redirect: "error", cache: "no-store", signal,
        headers: { "X-Customer-Context": encodeURIComponent(actor), ...(input === undefined ? {} : { "Content-Type": "application/json" }) },
        ...(input === undefined ? {} : { body: JSON.stringify(input) }),
      });
      try {
        if (response.headers.get("Cache-Control")?.toLowerCase() !== "no-store") return { kind: "unavailable" } as const;
        const body = await readBoundedJSON(response, { direction: "response", signal, maxBytes: directory ? customerCheckoutIntentPageMaxBytes : 4096, timeoutMs: 2000 });
        if (response.status === 200) return directory
          ? { kind: "directory", page: parseCustomerCheckoutIntentPage(body, actor, store, directory.after) } as const
          : { kind: "recorded", receipt: parseCustomerCheckoutIntentReceipt(body, actor, store, operation, input) } as const;
        if (body && typeof body === "object" && Object.keys(body).length === 1 && "error" in body && typeof body.error === "string") {
          return intentFailure(new DshPublicError(response.status, body.error));
        }
        return { kind: "unavailable" } as const;
      } finally { discardResponse(response); }
    } catch (error) { return intentFailure(error); }
  };
  const outcome = await exchange();
  signal.throwIfAborted();
  const after = await readCustomerAdmission(signal);
  if (!after.enabled) return { kind: "unavailable" };
  if (after.session?.role !== "customer" || after.session.actorId !== actor) return { kind: "signed-out" };
  return { outcome, expiresAt: Math.min(Date.parse(before.session.sessionExpiresAt), Date.parse(after.session.sessionExpiresAt)) };
});
