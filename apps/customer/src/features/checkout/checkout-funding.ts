import type { CustomerWalletBalance } from "@bthwani/wlt";

export type CheckoutFundingState =
  | { kind: "ready"; balance: CustomerWalletBalance; expiresAt: number; familyId?: string }
  | { kind: "signed-out" | "unavailable" };

// Read-only WLT evidence is usable in the checkout review only for the
// same verified Customer who owns the DSH cart, and only while current.
// This never authorizes a hold, debit, quote or Order.
export function alignCheckoutFunding(
  cartActorId: string, familyId: string | undefined, evidence: CheckoutFundingState, now: number,
): CheckoutFundingState {
  if (evidence.kind !== "ready") return evidence;
  if (evidence.balance.actorId !== cartActorId || evidence.familyId !== familyId ||
    !Number.isFinite(now) || !Number.isFinite(evidence.expiresAt) || evidence.expiresAt <= now) {
    return { kind: "signed-out" };
  }
  return evidence;
}
