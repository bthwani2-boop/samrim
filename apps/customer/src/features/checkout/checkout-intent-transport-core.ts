import { type CustomerCheckoutIntentReceipt, type CustomerCheckoutReviewInput, captureCustomerCheckoutReviewInput, DshPublicError, isPublicId, parseCustomerCheckoutIntentReceipt } from "@bthwani/dsh";
import { isIdentityActorId } from "@bthwani/identity";

type IntentOutcome = { kind: "recorded"; receipt: CustomerCheckoutIntentReceipt } |
  { kind: "not-found" | "conflict" | "unavailable" | "signed-out" };
export type CheckoutIntentState = { kind: "recorded"; receipt: CustomerCheckoutIntentReceipt; expiresAt: number } |
  { kind: "not-found" | "conflict"; expiresAt: number } |
  { kind: "unknown" | "unavailable" | "signed-out" };
type Verified = { outcome: IntentOutcome; expiresAt: number } | { kind: "signed-out" | "unavailable" };
type Exchange = (actor: string, store: string, operation: string, input: CustomerCheckoutReviewInput | undefined,
  signal: AbortSignal, dispatch: () => void) => Promise<Verified>;

export function intentFailure(error: unknown): IntentOutcome {
  if (error instanceof DshPublicError) {
    if (error.status === 404 && error.code === "CHECKOUT_INTENT_NOT_FOUND") return { kind: "not-found" };
    if (error.status === 409 && error.code === "CHECKOUT_INTENT_CONFLICT") return { kind: "conflict" };
  }
  return { kind: "unavailable" };
}

// Caller supplies the original operation identity. A missing readback never
// resolves an earlier write. Never generate or silently retry a new operation.
export function createCheckoutIntentTransport(exchange: Exchange) {
  async function execute(actor: string, store: string, operation: string,
    input: CustomerCheckoutReviewInput | undefined, caller: AbortSignal): Promise<CheckoutIntentState> {
    if (caller.aborted || !isIdentityActorId(actor) || !isPublicId(store) ||
      typeof operation !== "string" || operation.length < 8 || operation.length > 128 ||
      /[^A-Za-z0-9._-]/.test(operation)) return { kind: "unavailable" };
    const submitted = captureCustomerCheckoutReviewInput(input);
    if (input !== undefined && submitted === undefined) return { kind: "unavailable" };
    const cutoff = performance.now() + 12000;
    const signal = AbortSignal.any([caller, AbortSignal.timeout(12000)]);
    const current = () => !signal.aborted && performance.now() < cutoff;
    let dispatched = false;
    const uncertain = (): CheckoutIntentState => ({ kind: dispatched ? "unknown" : "unavailable" });
    let stop!: () => void;
    const stopped = new Promise<CheckoutIntentState>(resolve => {
      stop = () => resolve(uncertain());
      signal.addEventListener("abort", stop, { once: true });
    });
    try {
      const pending = exchange(actor, store, operation, submitted, signal, () => {
        if (!current()) throw Error("CHECKOUT_INTENT_DEADLINE");
        dispatched = submitted !== undefined;
      }).then((verified): CheckoutIntentState => {
        if (!current()) return uncertain();
        if ("kind" in verified) return dispatched ? uncertain() : verified;
        const { outcome, expiresAt } = verified;
        if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return uncertain();
        if (outcome.kind === "recorded") {
          const receipt = parseCustomerCheckoutIntentReceipt(outcome.receipt, actor, store, operation, submitted);
          return { kind: "recorded", receipt, expiresAt };
        }
        if (outcome.kind === "conflict" && dispatched) return { kind: "conflict", expiresAt };
        if (outcome.kind === "not-found" && submitted === undefined) return { kind: "not-found", expiresAt };
        return uncertain();
      });
      return await Promise.race([pending, stopped]);
    } catch { return uncertain(); }
    finally { signal.removeEventListener("abort", stop); }
  }
  return {
    recordCheckoutIntent: (actor: string, store: string, operation: string, input: CustomerCheckoutReviewInput, signal: AbortSignal) =>
      execute(actor, store, operation, input, signal),
    readCheckoutIntent: (actor: string, store: string, operation: string, signal: AbortSignal) =>
      execute(actor, store, operation, undefined, signal),
  };
}
