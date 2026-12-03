import { listCurrentCustomerCheckoutIntents, readCurrentCustomerCheckoutIntent, recordCurrentCustomerCheckoutIntent } from "@bthwani/dsh";
import { isDevice } from "expo-device";
import { Platform } from "react-native";
import { withVerifiedNativeCustomerRead } from "../access/customer-session-transport";
import { createCheckoutIntentTransport, intentFailure } from "./checkout-intent-transport-core";
import { checkoutOwnerOrigin } from "./checkout-review-read";

export const { recordCheckoutIntent, readCheckoutIntent, listCheckoutIntents } = createCheckoutIntentTransport(async (actor, store, operation, input, signal, dispatch, directory) => {
  const origin = checkoutOwnerOrigin(Platform.OS, isDevice, process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_IDENTITY_ORIGIN,
    process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_DSH_ORIGIN);
  if (!origin) return { kind: "unavailable" };
  const verified = await withVerifiedNativeCustomerRead(signal, async bearer => {
    try {
      signal.throwIfAborted();
      if (directory) {
        const page = await listCurrentCustomerCheckoutIntents(origin, bearer, actor, store, directory.after, signal);
        return { actorId: page.actorId, outcome: { kind: "directory", page } as const };
      }
      if (input !== undefined) dispatch();
      const receipt = input === undefined
        ? await readCurrentCustomerCheckoutIntent(origin, bearer, actor, store, operation, signal)
        : await recordCurrentCustomerCheckoutIntent(origin, bearer, actor, store, operation, input, signal);
      return { actorId: receipt.actorId, outcome: { kind: "recorded", receipt } as const };
    } catch (error) {
      return { actorId: actor, outcome: intentFailure(error) };
    }
  }, actor);
  return verified.kind === "ready" ? { outcome: verified.value.outcome, expiresAt: verified.expiresAt } : verified;
});
