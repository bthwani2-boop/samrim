import { type CheckoutCompositionChild, captureCheckoutCompositionChildren, parseCustomerCheckoutComposition, parseRegistrationAttempt } from "@bthwani/dsh";
import { isIdentityActorId } from "@bthwani/identity";
import { type MutationRecoveryPort, recoveryHash, runMutationRecovery, withRecoveryJournal } from "../mutation-recovery/mutation-recovery.ts";
import type { CompositionResult } from "./checkout-composition-operation.ts";

type Owner = (actor: string, operation: string, selection: readonly CheckoutCompositionChild[] | undefined, signal: AbortSignal, familyId?: string) => Promise<CompositionResult>;
type Attempt = { operationId: string; fingerprint: string };
export type CompositionRecovery = CompositionResult | { kind: "no-attempt" | "selection-changed" };

export function createCheckoutCompositionRecovery(port: MutationRecoveryPort, owner: Owner) {
  const fingerprint = (operation: string, children: readonly CheckoutCompositionChild[]) =>
    recoveryHash(port, JSON.stringify([operation, children.map(child => [child.storeId, child.operationId])]));

  async function matches(actor: string, attempt: Attempt, result: Extract<CompositionResult, { kind: "recorded" }>) {
    const receipt = parseCustomerCheckoutComposition(result.receipt, actor, attempt.operationId);
    return attempt.fingerprint === await fingerprint(attempt.operationId, receipt.children);
  }

  return async function recover(actor: string, selection: readonly CheckoutCompositionChild[] | undefined, caller: AbortSignal, familyId?: string): Promise<CompositionRecovery> {
    if (!isIdentityActorId(actor) || caller.aborted) return { kind: "unavailable" };
    const children = captureCheckoutCompositionChildren(selection);
    if (selection !== undefined && children === undefined) return { kind: "unavailable" };
    return runMutationRecovery<CompositionRecovery>(caller, async ({ signal, check, admit, dispatch }) => {
      const key = `bthwani.customer.multi-store-checkout.v1.${await recoveryHash(port, actor)}`;
      check();
      return withRecoveryJournal(port, key, signal, check, async journal => {
        const saved = parseRegistrationAttempt(journal.original);
        async function markSettled(attempt: Attempt) {
          try { await journal.replace(JSON.stringify({ ...attempt, settled: true })); }
          catch { check(); /* A verified receipt survives local settlement failure, but no new write is admitted. */ }
        }
        if (!saved && !children) return { kind: "no-attempt" };
        const same = saved && children && saved.fingerprint === await fingerprint(saved.operationId, children);
        check();
        // A changed selection requires explicit recovery first. A local marker
        // is only a UX gate, not authority: old versions also marked 409 settled.
        if (saved && children && !same && !saved.settled) return { kind: "selection-changed" };
        if (saved) {
          const result = await owner(actor, saved.operationId, undefined, signal, familyId);
          admit(result);
          if (result.kind === "recorded") {
            if (!await matches(actor, saved, result)) return { kind: "unavailable" };
            admit(result);
            if (!saved.settled) await markSettled(saved);
            admit(result);
            if (!children || same) return result;
            // Only a matching, current owner receipt permits a replacement.
          } else {
            if (!children) return result;
            if (!same) return result.kind === "not-found" ? { kind: "selection-changed" } : result;
            if (result.kind !== "not-found") return result;
          }
        }
        if (!children) return { kind: "unavailable" };
        const operationId = same && saved ? saved.operationId : port.randomUUID();
        const pending = { fingerprint: await fingerprint(operationId, children), operationId };
        const raw = JSON.stringify(pending);
        parseRegistrationAttempt(raw);
        await journal.replace(raw);
        dispatch();
        const result = await owner(actor, operationId, children, signal, familyId);
        admit(result);
        // Conflict is not a durable rejection receipt. Keep the same operation
        // recoverable until the owner confirms its original composition.
        if (result.kind === "recorded") {
          if (!await matches(actor, pending, result)) return { kind: "unknown" };
          admit(result);
          await markSettled(pending);
        }
        admit(result);
        return result;
      });
    });
  };
}
