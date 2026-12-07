import { createBrowserCustomerCommerce, DshPublicError, resolveDshBrowserOrigin } from "@bthwani/dsh";
import { isIdentitySessionContextLost, resolveIdentityBrowserOrigin } from "@bthwani/identity";
import { readCustomerBrowserAdmission } from "../access/customer-session-transport.web.ts";
import { createCheckoutIntentTransport, intentFailure } from "./checkout-intent-operations.ts";

export const { recordCheckoutIntent, readCheckoutIntent, listCheckoutIntents } = createCheckoutIntentTransport(async (actor, store, operation, input, signal, dispatch, directory, familyId) => {
  const expected = directory ? directory.familyId : familyId;
  if (!expected) return { kind: "signed-out" };
  try {
    const before = await readCustomerBrowserAdmission(signal, actor, expected, true);
    signal.throwIfAborted();
    const identityOrigin = resolveIdentityBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN);
    const dshOrigin = resolveDshBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN);
    const owner = createBrowserCustomerCommerce(identityOrigin, dshOrigin, before.session);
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
