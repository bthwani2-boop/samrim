import { type CheckoutCompositionChild, captureCheckoutCompositionChildren, parseRegistrationAttempt } from "@bthwani/dsh";
import { isIdentityActorId } from "@bthwani/identity";
import type { CheckoutRecoveryPort } from "../checkout/checkout-intent-recovery.ts";
import type { CompositionResult } from "./checkout-composition-core.ts";

type Owner = (actor: string, operation: string, selection: readonly CheckoutCompositionChild[] | undefined, signal: AbortSignal) => Promise<CompositionResult>;
export type CompositionRecovery = CompositionResult | { kind: "no-attempt" | "selection-changed" };

export function createCheckoutCompositionRecovery(port: CheckoutRecoveryPort, owner: Owner) {
  async function hash(value: string) {
    const digest = await port.digest(value);
    if (digest.length !== 64 || /[^a-f0-9]/.test(digest)) throw new Error("Invalid checkout composition digest");
    return digest;
  }
  const fingerprint = (operation: string, children: readonly CheckoutCompositionChild[]) =>
    hash(JSON.stringify([operation, children.map(child => [child.storeId, child.operationId])]));

  async function markSettled(key: string, attempt: { operationId: string; fingerprint: string }) {
    try {
      await port.write(key, JSON.stringify({ ...attempt, settled: true }));
    } catch {
      // The original ID remains recoverable even if the local marker cannot be written.
    }
  }

  return async function recover(actor: string, selection: readonly CheckoutCompositionChild[] | undefined, signal: AbortSignal): Promise<CompositionRecovery> {
    if (!isIdentityActorId(actor) || signal.aborted) return { kind: "unavailable" };
    const children = captureCheckoutCompositionChildren(selection);
    if (selection !== undefined && children === undefined) return { kind: "unavailable" };
    try {
      const key = `bthwani.customer.multi-store-checkout.v1.${await hash(actor)}`;
      signal.throwIfAborted();
      return await port.lock(key, signal, async () => {
        signal.throwIfAborted();
        const saved = parseRegistrationAttempt(await port.read(key));
        signal.throwIfAborted();
        if (!saved && !children) return { kind: "no-attempt" };
        const same = saved && children && saved.fingerprint === await fingerprint(saved.operationId, children);
        if (saved && children && !same && !saved.settled) return { kind: "selection-changed" };
        if (saved && (!children || same)) {
          const result = await owner(actor, saved.operationId, undefined, signal);
          signal.throwIfAborted();
          if (result.kind === "recorded") {
            if (saved.fingerprint !== await fingerprint(saved.operationId, result.receipt.children)) return { kind: "unavailable" };
            signal.throwIfAborted();
            if (!saved.settled) await markSettled(key, saved);
            signal.throwIfAborted();
            return result;
          }
          if (!children || result.kind !== "not-found") return result;
        }
        if (!children) return { kind: "unavailable" };
        const operationId = same && saved ? saved.operationId : port.randomUUID();
        const pending = { fingerprint: await fingerprint(operationId, children), operationId };
        const raw = JSON.stringify(pending);
        parseRegistrationAttempt(raw);
        signal.throwIfAborted();
        await port.write(key, raw);
        if (await port.read(key) !== raw) return { kind: "unavailable" };
        signal.throwIfAborted();
        const result = await owner(actor, operationId, children, signal);
        if (signal.aborted) return { kind: "unknown" };
        if (result.kind === "recorded" || result.kind === "conflict") await markSettled(key, pending);
        return signal.aborted ? { kind: "unknown" } : result;
      });
    } catch { return { kind: "unavailable" }; }
  };
}
