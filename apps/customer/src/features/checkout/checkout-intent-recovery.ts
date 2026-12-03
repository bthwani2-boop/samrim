import { type CustomerCheckoutReviewInput, captureCustomerCheckoutReviewInput, isPublicId, parseCustomerCheckoutIntentReceipt, parseRegistrationAttempt } from "@bthwani/dsh";
import { isIdentityActorId } from "@bthwani/identity";
import type { CheckoutIntentState } from "./checkout-intent-transport-core.ts";

export type CheckoutRecoveryPort = {
  read: (key: string) => Promise<string | null>;
  write: (key: string, value: string) => Promise<void>;
  lock: <T>(key: string, signal: AbortSignal, action: () => Promise<T>) => Promise<T>;
  digest: (value: string) => Promise<string>;
  randomUUID: () => string;
};
type Owner = {
  readCheckoutIntent: (actor: string, store: string, operation: string, signal: AbortSignal) => Promise<CheckoutIntentState>;
  recordCheckoutIntent: (actor: string, store: string, operation: string, input: CustomerCheckoutReviewInput, signal: AbortSignal) => Promise<CheckoutIntentState>;
};
export type CheckoutRecoveryState = CheckoutIntentState | { kind: "no-attempt" | "mismatch" };

async function hash(port: CheckoutRecoveryPort, value: string) {
  const digest = await port.digest(value);
  if (!/^[a-f0-9]{64}$/.test(digest)) throw Error("CHECKOUT_RECOVERY_INVALID");
  return digest;
}

// Persist only the opaque generation and salted fingerprint; no credential,
// receipt or recipient fields. Store and Customer bind the recovery namespace,
// not the currently displayed cart version. Only the owner may resolve it.
export function createCheckoutIntentRecovery(port: CheckoutRecoveryPort, owner: Owner) {
  return async function recover(actor: string, store: string, input: CustomerCheckoutReviewInput | undefined,
    signal: AbortSignal): Promise<CheckoutRecoveryState> {
    if (!isIdentityActorId(actor) || !isPublicId(store) || signal.aborted) return { kind: "unavailable" };
    const submitted = captureCustomerCheckoutReviewInput(input);
    if (input !== undefined && submitted === undefined) return { kind: "unavailable" };
    try {
      const key = "bthwani.customer.checkout-attempt.v1." + await hash(port, JSON.stringify([actor, store]));
      signal.throwIfAborted();
      return await port.lock(key, signal, async () => {
        signal.throwIfAborted();
        const previous = parseRegistrationAttempt(await port.read(key));
        signal.throwIfAborted();
        // There is no terminal abandonment/confirmation command yet. Never
        // replace a previous generation, even if a GET currently finds nothing.
        if (previous?.settled) return { kind: "unavailable" };
        if (submitted === undefined) return previous
          ? owner.readCheckoutIntent(actor, store, previous.operationId, signal) : { kind: "no-attempt" };
        const operationId = previous?.operationId ?? port.randomUUID();
        const fingerprint = await hash(port, JSON.stringify([operationId, submitted.expectedCartVersion,
          submitted.salesChannel, submitted.recipientPurpose, submitted.fulfillmentMode, submitted.addressId ?? null,
          submitted.expectedAddressVersion ?? null, submitted.recipientName ?? null, submitted.recipientPhone ?? null,
          submitted.deliveryInstructions ?? null]));
        signal.throwIfAborted();
        if (previous && previous.fingerprint !== fingerprint) return { kind: "mismatch" };
        if (previous) {
          const outcome = await owner.readCheckoutIntent(actor, store, operationId, signal);
          signal.throwIfAborted();
          if (outcome.kind === "recorded") {
            parseCustomerCheckoutIntentReceipt(outcome.receipt, actor, store, operationId, submitted);
            return outcome;
          }
          if (outcome.kind !== "not-found") return outcome;
        } else {
          const raw = JSON.stringify({ fingerprint, operationId });
          parseRegistrationAttempt(raw);
          await port.write(key, raw);
          // A storage failure or competing generation cannot admit a write.
          if (await port.read(key) !== raw) return { kind: "unavailable" };
        }
        signal.throwIfAborted();
        return owner.recordCheckoutIntent(actor, store, operationId, submitted, signal);
      });
    } catch { return { kind: "unavailable" }; }
  };
}
