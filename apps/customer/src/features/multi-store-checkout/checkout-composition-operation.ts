import { type CheckoutCompositionChild, type CustomerCheckoutComposition, captureCheckoutCompositionChildren, DshPublicError, isDshOperationId, parseCustomerCheckoutComposition } from "@bthwani/dsh";
import { isIdentityActorId } from "@bthwani/identity";
import { runCustomerOwnerOperation } from "../access/owner-operation-lifetime.ts";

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
    if (caller.aborted || !isIdentityActorId(actor) || !isDshOperationId(operation)) return { kind: "unavailable" };
    const children = captureCheckoutCompositionChildren(selected);
    if (selected !== undefined && children === undefined) return { kind: "unavailable" };
    let sent = false;
    const uncertain = (): CompositionResult => ({ kind: sent ? "unknown" : "unavailable" });
    return runCustomerOwnerOperation<CompositionResult>(caller, 12000, async (signal, check) => {
      const verified = await exchange(actor, operation, children, signal, () => {
        check();
        sent = children !== undefined;
      }, familyId);
      check();
      if ("kind" in verified) return sent ? uncertain() : verified;
      const { outcome, expiresAt } = verified;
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
    }, uncertain, result => "expiresAt" in result ? result.expiresAt : null);
  };
}
