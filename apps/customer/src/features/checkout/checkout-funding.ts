import { createIdentityExpiryClock } from "@bthwani/identity";
import { readVerifiedWallet } from "../wallet/wallet-read";
import { alignCheckoutFunding, type CheckoutFundingState } from "./checkout-funding-state";

// Admit WLT evidence for the exact initiating DSH cart context on either platform.
export async function readCheckoutFunding(
  cartActorId: string, signal: AbortSignal, familyId?: string,
): Promise<CheckoutFundingState> {
  const now = createIdentityExpiryClock();
  const result = await readVerifiedWallet(signal, cartActorId, familyId);
  signal.throwIfAborted();
  return alignCheckoutFunding(cartActorId, familyId, result, now());
}
