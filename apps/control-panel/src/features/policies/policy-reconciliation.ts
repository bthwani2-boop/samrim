import type { dshCommandLifetime } from "../command-recovery/dsh-command-settlement.ts";

type PolicyReceipt<T> = Readonly<{ policy: T; replay: boolean }>;
type OwnerEvidence<T> = Readonly<{ value: T; expiresAt: number }>;
type PolicySettlement<T> =
  | { status: "confirmed"; current: T; replay: boolean; superseded: boolean }
  | { status: "conflict" | "denied" | "rejected" }
  | { status: "unknown"; readDenied?: true };

/** Preserve both admitted owner documents and their earliest absolute
 * lifetime through the entire local settlement. The relative operation
 * budget cannot renew an expired Identity observation. A newer revision
 * proves current readback, not a second write or a renewed first receipt. */
export async function reconcilePolicyReceipt<T extends {version: number}>(
  lifetime: ReturnType<typeof dshCommandLifetime>,
  write: () => Promise<OwnerEvidence<PolicyReceipt<T>>>,
  read: () => Promise<OwnerEvidence<T | null>>,
): Promise<PolicySettlement<T>> {
  let receipt: PolicyReceipt<T>;
  try {
    lifetime.requireCurrent();
    const evidence = await write();
    lifetime.admit(evidence.expiresAt);
    receipt = evidence.value;
  } catch (error) {
    return { status: lifetime.refusal(error).status };
  }
  try {
    lifetime.requireCurrent();
    const evidence = await read();
    lifetime.admit(evidence.expiresAt);
    const current = evidence.value;
    if (!current || !(current.version > receipt.policy.version ||
      (current.version === receipt.policy.version && JSON.stringify(current) === JSON.stringify(receipt.policy)))) {
      return { status: "unknown" };
    }
    lifetime.requireCurrent();
    return { status: "confirmed", current, replay: receipt.replay, superseded: current.version > receipt.policy.version };
  } catch (error) {
    return lifetime.refusal(error).status === "denied" ? { status: "unknown", readDenied: true } : { status: "unknown" };
  }
}
