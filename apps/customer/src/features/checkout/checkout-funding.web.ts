import { readVerifiedWallet } from "../wallet/wallet-read.web";
import { alignCheckoutFunding, type CheckoutFundingState } from "./checkout-funding-state";

export async function readCheckoutFunding(cartActorId: string, signal: AbortSignal, familyId?: string): Promise<CheckoutFundingState> {
  const result = await readVerifiedWallet(signal, cartActorId, familyId);
  signal.throwIfAborted();
  return alignCheckoutFunding(cartActorId, result);
}
