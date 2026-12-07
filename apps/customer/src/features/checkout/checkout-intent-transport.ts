import { listCurrentCustomerCheckoutIntents, readCurrentCustomerCheckoutIntent, recordCurrentCustomerCheckoutIntent } from "@bthwani/dsh";
import { withVerifiedNativeCustomerRead } from "../access/customer-session-transport";
import { customerOwnerConfiguration } from "../access/owner-configuration";
import { createCheckoutIntentTransport, intentFailure } from "./checkout-intent-operations";

export const { recordCheckoutIntent, readCheckoutIntent, listCheckoutIntents } = createCheckoutIntentTransport(async (actor, store, operation, input, signal, dispatch, directory, familyId) => {
  if (familyId !== undefined || directory?.familyId !== undefined) return { kind: "signed-out" };
  const origin = customerOwnerConfiguration.nativeDshOrigin;
  if (!origin) return { kind: "unavailable" };
  const verified = await withVerifiedNativeCustomerRead(signal, async bearer => {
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
  }, actor);
  if (verified.kind === "settled-error") return { outcome: intentFailure(verified.error), expiresAt: verified.expiresAt };
  return verified.kind === "ready" ? { outcome: verified.value.outcome, expiresAt: verified.expiresAt } : verified;
});
