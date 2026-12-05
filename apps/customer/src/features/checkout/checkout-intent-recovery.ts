import { type CustomerCheckoutReviewInput, captureCustomerCheckoutReviewInput, isPublicId, parseCustomerCheckoutIntentReceipt, parseRegistrationAttempt } from "@bthwani/dsh";
import { isIdentityActorId } from "@bthwani/identity";
import { type MutationRecoveryPort, recoveryHash, runMutationRecovery } from "../mutation-recovery/recovery-core.ts";
import type { CheckoutIntentState } from "./checkout-intent-transport-core.ts";

type Owner = {
  readCheckoutIntent: (actor: string, store: string, operation: string, signal: AbortSignal, familyId?: string) => Promise<CheckoutIntentState>;
  recordCheckoutIntent: (actor: string, store: string, operation: string, input: CustomerCheckoutReviewInput, signal: AbortSignal, familyId?: string) => Promise<CheckoutIntentState>;
};
export type CheckoutRecoveryState = CheckoutIntentState | { kind: "no-attempt" | "mismatch" };

// Persist only the opaque generation and salted fingerprint; no credential,
// receipt or recipient fields. Store and Customer bind the recovery namespace,
// not the currently displayed cart version. Only the owner may resolve it.
export function createCheckoutIntentRecovery(port: MutationRecoveryPort, owner: Owner) {
  return async function recover(actor: string, store: string, input: CustomerCheckoutReviewInput | undefined,
    caller: AbortSignal, familyId?: string): Promise<CheckoutRecoveryState> {
    if (!isIdentityActorId(actor) || !isPublicId(store) || caller.aborted) return { kind: "unavailable" };
    const submitted = captureCustomerCheckoutReviewInput(input);
    if (input !== undefined && submitted === undefined) return { kind: "unavailable" };
    return runMutationRecovery<CheckoutRecoveryState>(caller, async ({ signal, check, admit, dispatch }) => {
      const key = `bthwani.customer.checkout-attempt.v1.${await recoveryHash(port, JSON.stringify([actor, store]))}`;
      check();
      return port.lock(key, signal, async () => {
        check();
        const previous = parseRegistrationAttempt(await port.read(key));
        check();
        // No terminal abandonment/confirmation command exists yet. Never
        // replace a previous generation, even if a GET currently finds nothing.
        if (previous?.settled) return { kind: "unavailable" };
        if (submitted === undefined) {
          if (!previous) return { kind: "no-attempt" };
          const result = await owner.readCheckoutIntent(actor, store, previous.operationId, signal, familyId);
          admit(result);
          return result;
        }
        const operationId = previous?.operationId ?? port.randomUUID();
        const fingerprint = await recoveryHash(port, JSON.stringify([operationId, submitted.expectedCartVersion,
          submitted.salesChannel, submitted.recipientPurpose, submitted.fulfillmentMode, submitted.addressId ?? null,
          submitted.expectedAddressVersion ?? null, submitted.recipientName ?? null, submitted.recipientPhone ?? null,
          submitted.deliveryInstructions ?? null]));
        check();
        if (previous && previous.fingerprint !== fingerprint) return { kind: "mismatch" };
        if (previous) {
          const outcome = await owner.readCheckoutIntent(actor, store, operationId, signal, familyId);
          admit(outcome);
          if (outcome.kind === "recorded") {
            parseCustomerCheckoutIntentReceipt(outcome.receipt, actor, store, operationId, submitted);
            return outcome;
          }
          if (outcome.kind !== "not-found") return outcome;
        } else {
          const raw = JSON.stringify({ fingerprint, operationId });
          parseRegistrationAttempt(raw);
          check();
          await port.write(key, raw);
          check();
          // A storage failure or competing generation cannot admit a write.
          if (await port.read(key) !== raw) return { kind: "unavailable" };
        }
        dispatch();
        const result = await owner.recordCheckoutIntent(actor, store, operationId, submitted, signal, familyId);
        admit(result);
        return result;
      });
    });
  };
}