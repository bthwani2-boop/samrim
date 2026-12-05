import { type CheckoutCompositionChild, type CustomerCheckoutComposition, captureCheckoutCompositionChildren, DshPublicError, parseCustomerCheckoutComposition } from "@bthwani/dsh";
import { isIdentityActorId } from "@bthwani/identity";

export const compositionRoute = "/api/customer-auth/checkout-composition";
export function compositionOperation(value: unknown): value is string {
  return typeof value === "string" && value.length >= 8 && value.length <= 128 && !/[^A-Za-z0-9._-]/.test(value);
}

type Outcome = { kind: "recorded"; receipt: CustomerCheckoutComposition } | { kind: "not-found" | "conflict" | "unavailable" };
export type CompositionResult = { kind: "recorded"; receipt: CustomerCheckoutComposition; expiresAt: number } |
  { kind: "not-found" | "conflict"; expiresAt: number } | { kind: "unknown" | "unavailable" | "signed-out" };
type Verified = { outcome: Outcome; expiresAt: number } | { kind: "unavailable" | "signed-out" };
type Exchange = (actor: string, operation: string, children: readonly CheckoutCompositionChild[] | undefined,
  signal: AbortSignal, dispatch: () => void, familyId?: string) => Promise<Verified>;

export function compositionOwnerFailure(error: unknown): Outcome {
  if (error instanceof DshPublicError) {
    if (error.status === 404 && error.code === "CHECKOUT_COMPOSITION_NOT_FOUND") return { kind: "not-found" };
    if (error.status === 409 && error.code === "CHECKOUT_COMPOSITION_CONFLICT") return { kind: "conflict" };
  }
  return { kind: "unavailable" };
}

export function createCompositionExchange(exchange: Exchange) {
  return async function run(actor: string, operation: string, selected: readonly CheckoutCompositionChild[] | undefined,
    caller: AbortSignal, familyId?: string): Promise<CompositionResult> {
    if (caller.aborted || !isIdentityActorId(actor) || !compositionOperation(operation)) return { kind: "unavailable" };
    const children = captureCheckoutCompositionChildren(selected);
    if (selected !== undefined && children === undefined) return { kind: "unavailable" };
    const cutoff = performance.now() + 12_000;
    const signal = AbortSignal.any([caller, AbortSignal.timeout(12_000)]);
    const current = () => !signal.aborted && performance.now() < cutoff;
    let sent = false;
    const uncertain = (): CompositionResult => ({ kind: sent ? "unknown" : "unavailable" });
    let stop!: () => void;
    const stopped = new Promise<CompositionResult>(resolve => {
      stop = () => resolve(uncertain());
      signal.addEventListener("abort", stop, { once: true });
    });
    try {
      const pending = exchange(actor, operation, children, signal, () => {
        if (!current()) throw new Error("Checkout composition deadline elapsed");
        sent = children !== undefined;
      }, familyId).then((verified): CompositionResult => {
        if (!current()) return uncertain();
        if ("kind" in verified) return sent ? uncertain() : verified;
        const { outcome, expiresAt } = verified;
        if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return uncertain();
        if (outcome.kind === "recorded") {
          const receipt = parseCustomerCheckoutComposition(outcome.receipt, actor, operation);
          if (children && (children.length !== receipt.children.length || children.some((child, i) =>
            child.storeId !== receipt.children[i]?.storeId || child.operationId !== receipt.children[i]?.operationId))) return uncertain();
          return { kind: "recorded", receipt, expiresAt };
        }
        if ((sent && outcome.kind === "conflict") || (children === undefined && outcome.kind === "not-found")) {
          return { kind: outcome.kind, expiresAt };
        }
        return uncertain();
      });
      return await Promise.race([pending, stopped]);
    } catch { return uncertain(); }
    finally { signal.removeEventListener("abort", stop); }
  };
}
