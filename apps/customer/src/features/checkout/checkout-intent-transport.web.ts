import { createBrowserCustomerCommerce } from "@bthwani/dsh";
import { isIdentitySessionContextLost } from "@bthwani/identity";
import { customerBrowserOrigins } from "../access/browser-owner-configuration.ts";
import { readCustomerBrowserAdmission } from "../access/customer-session-transport.web.ts";
import { createCheckoutIntentTransport, intentFailure } from "./checkout-intent-transport-core.ts";

export const { recordCheckoutIntent, readCheckoutIntent, listCheckoutIntents } = createCheckoutIntentTransport(async (actor, store, operation, input, signal, dispatch, directory, familyId) => {
  const expected = directory ? directory.familyId : familyId;
  if (!expected) return { kind: "signed-out" };
  try {
    const before = await readCustomerBrowserAdmission(signal, actor, expected, true);
    signal.throwIfAborted();
    if (!before.enabled) return { kind: "unavailable" };
    if (!before.session || before.renewalRequired) return { kind: "signed-out" };
    const initial = before.expiresAt;
    const origins = customerBrowserOrigins();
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
      const after = await readCustomerBrowserAdmission(signal, actor, expected);
      signal.throwIfAborted();
      if (!after.enabled || after.renewalRequired) return { kind: "unavailable" };
      if (!after.session) return { kind: "signed-out" };
      const expiry = after.expiresAt;
      return { outcome: intentFailure(error), expiresAt: Math.min(initial, expiry) };
    }
  } catch (error) {
    signal.throwIfAborted();
    if (isIdentitySessionContextLost(error)) return { kind: "signed-out" };
    throw error;
  }
});
