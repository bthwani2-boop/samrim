import { createBrowserCustomerCommerce, DshPublicError } from "@bthwani/dsh";
import { isIdentitySessionContextLost } from "@bthwani/identity";
import { customerBrowserOrigins } from "../access/browser-owner-configuration.ts";
import { readCustomerBrowserAdmission } from "../access/customer-session-transport.web.ts";
import { createCheckoutIntentTransport, intentFailure } from "./checkout-intent-operations.ts";

export const { recordCheckoutIntent, readCheckoutIntent, listCheckoutIntents } = createCheckoutIntentTransport(async (actor, store, operation, input, signal, dispatch, directory, familyId) => {
  const expected = directory ? directory.familyId : familyId;
  if (!expected) return { kind: "signed-out" };
  try {
    const before = await readCustomerBrowserAdmission(signal, actor, expected, true);
    signal.throwIfAborted();
    if (!before.enabled) return { kind: "unavailable" };
    if (!before.session || before.renewalRequired) return { kind: "signed-out" };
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
      if (isIdentitySessionContextLost(error)) return { kind: "signed-out" };
      if (!(error instanceof DshPublicError) || error.settledExpiresAt === undefined) return { kind: "unavailable" };
      return { outcome: intentFailure(error), expiresAt: error.settledExpiresAt };
    }
  } catch (error) {
    signal.throwIfAborted();
    if (isIdentitySessionContextLost(error)) return { kind: "signed-out" };
    throw error;
  }
});
