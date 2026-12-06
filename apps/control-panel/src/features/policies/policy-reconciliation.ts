import { createHttpDeadline } from "@bthwani/http-json";
import { dshCommandRefusal } from "../command-recovery/dsh-command-refusal.ts";

export function policyLifetime(parent?: AbortSignal) {
  const deadline = createHttpDeadline(10_000);
  const signal = AbortSignal.any([AbortSignal.timeout(10_000), ...(parent ? [parent] : [])]);
  const current = () => !signal.aborted && deadline.remaining() > 0;
  return Object.freeze({
    signal,
    current,
    requireCurrent() {
      if (!current()) throw new Error("POLICY_OPERATION_EXPIRED");
    },
  });
}

/** Both documents have already been admitted and detached by the DSH SDK.
 * At an equal revision their canonical projections must be identical.
 * A newer revision is valid readback evidence, never a second write.
 */
function confirmsPolicyReadback(committed: {version: number}, current: {version: number}): boolean {
  return current.version > committed.version ||
    (current.version === committed.version && JSON.stringify(current) === JSON.stringify(committed));
}

type PolicyReceipt<T> = Readonly<{ policy: T; replay: boolean }>;
type PolicySettlement<T> =
  | { status: "confirmed"; current: T; replay: boolean; superseded: boolean }
  | { status: "conflict" | "denied" | "rejected" }
  | { status: "unknown"; readDenied?: true };

/** One presentation settlement and elapsed deadline for all versioned city
 * policies. DSH admits both documents; late or corrupt time cannot turn
 * an unknown command into a refusal or a confirmed readback. */
export async function reconcilePolicyReceipt<T extends {version: number}>(
  lifetime: ReturnType<typeof policyLifetime>,
  write: () => Promise<PolicyReceipt<T>>,
  read: () => Promise<T | null>,
): Promise<PolicySettlement<T>> {
  let receipt: PolicyReceipt<T>;
  try {
    lifetime.requireCurrent();
    receipt = await write();
  } catch (error) {
    return { status: lifetime.current() ? dshCommandRefusal("store-policy", error, lifetime.signal).status : "unknown" };
  }
  if (!lifetime.current()) return { status: "unknown" };
  try {
    const current = await read();
    if (!lifetime.current() || !current || !confirmsPolicyReadback(receipt.policy, current)) return { status: "unknown" };
    return { status: "confirmed", current, replay: receipt.replay, superseded: current.version > receipt.policy.version };
  } catch (error) {
    return lifetime.current() && dshCommandRefusal("store-policy", error, lifetime.signal).status === "denied"
      ? { status: "unknown", readDenied: true } : { status: "unknown" };
  }
}
