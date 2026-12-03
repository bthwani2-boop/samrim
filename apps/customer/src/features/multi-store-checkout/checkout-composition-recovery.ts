import { type CheckoutCompositionChild, captureCheckoutCompositionChildren, parseRegistrationAttempt } from "@bthwani/dsh";
import { isIdentityActorId } from "@bthwani/identity";
import { type CheckoutRecoveryPort, recoveryHash, runCheckoutRecovery } from "../checkout/checkout-recovery-core.ts";
import type { CompositionResult } from "./checkout-composition-core.ts";

type Owner = (actor: string, operation: string, selection: readonly CheckoutCompositionChild[] | undefined, signal: AbortSignal) => Promise<CompositionResult>;
export type CompositionRecovery = CompositionResult | { kind: "no-attempt" | "selection-changed" };

export function createCheckoutCompositionRecovery(port: CheckoutRecoveryPort, owner: Owner) {
  const fingerprint = (operation: string, children: readonly CheckoutCompositionChild[]) =>
    recoveryHash(port, JSON.stringify([operation, children.map(child => [child.storeId, child.operationId])]));

  async function markSettled(key: string, attempt: { operationId: string; fingerprint: string }) {
    try {
      await port.write(key, JSON.stringify({ ...attempt, settled: true }));
    } catch {
      // The original ID remains recoverable even if the local marker cannot be written.
    }
  }

  return async function recover(actor: string, selection: readonly CheckoutCompositionChild[] | undefined, caller: AbortSignal): Promise<CompositionRecovery> {
    if (!isIdentityActorId(actor) || caller.aborted) return { kind: "unavailable" };
    const children = captureCheckoutCompositionChildren(selection);
    if (selection !== undefined && children === undefined) return { kind: "unavailable" };
    return runCheckoutRecovery<CompositionRecovery>(caller, async ({ signal, check, admit, dispatch }) => {
      const key = "bthwani.customer.multi-store-checkout.v1." + await recoveryHash(port, actor);
      check();
      return port.lock(key, signal, async () => {
        check();
        const saved = parseRegistrationAttempt(await port.read(key));
        check();
        if (!saved && !children) return { kind: "no-attempt" };
        const same = saved && children && saved.fingerprint === await fingerprint(saved.operationId, children);
        check();
        if (saved && children && !same && !saved.settled) return { kind: "selection-changed" };
        if (saved && (!children || same)) {
          const result = await owner(actor, saved.operationId, undefined, signal);
          admit(result);
          if (result.kind === "recorded") {
            if (saved.fingerprint !== await fingerprint(saved.operationId, result.receipt.children)) return { kind: "unavailable" };
            admit(result);
            if (!saved.settled) await markSettled(key, saved);
            check();
            return result;
          }
          if (!children || result.kind !== "not-found") return result;
        }
        if (!children) return { kind: "unavailable" };
        const operationId = same && saved ? saved.operationId : port.randomUUID();
        const pending = { fingerprint: await fingerprint(operationId, children), operationId };
        const raw = JSON.stringify(pending);
        parseRegistrationAttempt(raw);
        check();
        await port.write(key, raw);
        check();
        if (await port.read(key) !== raw) return { kind: "unavailable" };
        dispatch();
        const result = await owner(actor, operationId, children, signal);
        admit(result);
        if (result.kind === "recorded" || result.kind === "conflict") await markSettled(key, pending);
        check();
        return result;
      });
    });
  };
}