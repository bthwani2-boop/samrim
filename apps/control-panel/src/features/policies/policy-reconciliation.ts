import { storeCommandRefusal } from "../command-recovery/store-command-refusal.ts";

export function policyLifetime(signal?: AbortSignal) {
  return AbortSignal.any([AbortSignal.timeout(10000), ...(signal ? [signal] : [])]);
}


/** Both documents have already been admitted and detached by the DSH SDK.
 * At an equal revision their canonical projections must be identical.
 * A newer revision is valid readback evidence, never a second write.
 */
function confirmsPolicyReadback(committed: {version: number}, current: {version: number}, signal: AbortSignal): boolean {
  return !signal.aborted && (current.version > committed.version ||
    (current.version === committed.version && JSON.stringify(current) === JSON.stringify(committed)));
}


type PolicyReceipt<T> = Readonly<{ policy: T; replay: boolean }>;
type PolicySettlement<T> =
  | { status: "confirmed"; current: T; replay: boolean; superseded: boolean }
  | { status: "conflict" | "denied" | "rejected" }
  | { status: "unknown"; readDenied?: true };

/** One presentation settlement for all versioned city policies. Only the DSH
 * SDK admits the receipt and current document. A refusal after an admitted
 * receipt cannot prove that the earlier command had no effect. */
export async function reconcilePolicyReceipt<T extends {version: number}>(
  signal: AbortSignal,
  write: () => Promise<PolicyReceipt<T>>,
  read: () => Promise<T | null>,
): Promise<PolicySettlement<T>> {
  let receipt: PolicyReceipt<T>;
  try {
    signal.throwIfAborted();
    receipt = await write();
  } catch (error) {
    const status = storeCommandRefusal(error, signal);
    return { status };
  }
  if (signal.aborted) return { status: "unknown" };
  try {
    const current = await read();
    if (!current || !confirmsPolicyReadback(receipt.policy, current, signal)) return { status: "unknown" };
    return { status: "confirmed", current, replay: receipt.replay, superseded: current.version > receipt.policy.version };
  } catch (error) {
    return storeCommandRefusal(error, signal) === "denied" ? { status: "unknown", readDenied: true } : { status: "unknown" };
  }
}
