import { DshPublicError } from "@bthwani/dsh";
import { createHttpDeadline } from "@bthwani/http-json";
import { createIdentityExpiryClock } from "@bthwani/identity";
import { dshCommandRefusal } from "../command-recovery/dsh-command-refusal.ts";

export function policyLifetime(parent?: AbortSignal) {
  const deadline = createHttpDeadline(10_000);
  const now = createIdentityExpiryClock();
  const signal = AbortSignal.any([AbortSignal.timeout(10_000), ...(parent ? [parent] : [])]);
  let bound = Infinity, retired = false;
  function current() {
    if (retired || signal.aborted || deadline.remaining() <= 0 || !(now() < bound)) {
      retired = true;
      return false;
    }
    return true;
  }
  function requireCurrent() {
    if (!current()) throw new Error("POLICY_OPERATION_EXPIRED");
  }
  function admit(expiresAt: number) {
    if (!Number.isSafeInteger(expiresAt)) retired = true;
    else bound = Math.min(bound, expiresAt);
    requireCurrent();
  }
  function refusal(error: unknown) {
    if (error instanceof DshPublicError && error.settledExpiresAt !== undefined) {
      try { admit(error.settledExpiresAt); }
      catch { return "unknown" as const; }
    }
    return current() ? dshCommandRefusal("store-policy", error, signal).status : "unknown";
  }
  return Object.freeze({ signal, current, requireCurrent, admit, refusal });
}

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
  lifetime: ReturnType<typeof policyLifetime>,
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
    return { status: lifetime.refusal(error) };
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
    return lifetime.refusal(error) === "denied" ? { status: "unknown", readDenied: true } : { status: "unknown" };
  }
}
