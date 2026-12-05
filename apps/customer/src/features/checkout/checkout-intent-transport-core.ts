import { type CustomerCheckoutIntentPage, type CustomerCheckoutIntentReceipt, type CustomerCheckoutReviewInput, captureCustomerCheckoutReviewInput, DshPublicError, isPublicId, parseCustomerCheckoutIntentPage, parseCustomerCheckoutIntentReceipt } from "@bthwani/dsh";
import { isIdentityActorId } from "@bthwani/identity";
import { type CheckoutReviewConflict, checkoutReviewFailure } from "./checkout-review-read.ts";

type SelectionConflict = { kind: "selection-conflict"; code: CheckoutReviewConflict | "ADDRESS_UNSERVICEABLE" };
type IntentOutcome = { kind: "recorded"; receipt: CustomerCheckoutIntentReceipt } |
  { kind: "directory"; page: CustomerCheckoutIntentPage } |
  SelectionConflict |
  { kind: "not-found" | "conflict" | "unavailable" | "signed-out" };
export type CheckoutIntentState = { kind: "recorded"; receipt: CustomerCheckoutIntentReceipt; expiresAt: number } |
  (SelectionConflict & { expiresAt: number }) |
  { kind: "not-found" | "conflict"; expiresAt: number } |
  { kind: "unknown" | "unavailable" | "signed-out" };
export type CheckoutIntentDirectoryState = { kind: "directory"; page: CustomerCheckoutIntentPage; expiresAt: number } |
  { kind: "unavailable" | "signed-out" };
type Directory = Readonly<{ after: string | undefined; familyId?: string }>;
type Verified = { outcome: IntentOutcome; expiresAt: number } | { kind: "signed-out" | "unavailable" };
type Exchange = (actor: string, store: string, operation: string, input: CustomerCheckoutReviewInput | undefined,
  signal: AbortSignal, dispatch: () => void, directory?: Directory, familyId?: string) => Promise<Verified>;

export function intentFailure(error: unknown): IntentOutcome {
  if (error instanceof DshPublicError) {
    if (error.status === 404 && error.code === "CHECKOUT_INTENT_NOT_FOUND") return { kind: "not-found" };
    if (error.status === 409 && error.code === "CHECKOUT_INTENT_CONFLICT") return { kind: "conflict" };
    if (error.status === 409 && error.code === "ADDRESS_UNSERVICEABLE") return { kind: "selection-conflict", code: error.code };
    const conflict = checkoutReviewFailure(error);
    if (conflict.kind === "conflict") return { kind: "selection-conflict", code: conflict.code };
  }
  return { kind: "unavailable" };
}

// Caller supplies the original operation identity. A missing readback never
// resolves an earlier write. Never generate or silently retry a new operation.
export function createCheckoutIntentTransport(exchange: Exchange) {
  async function execute(actor: string, store: string, operation: string,
        input: CustomerCheckoutReviewInput | undefined, caller: AbortSignal, directory?: Directory, familyId?: string): Promise<CheckoutIntentState | CheckoutIntentDirectoryState> {
    const valid = (value: unknown): value is string => typeof value === "string" &&
      value.length >= 8 && value.length <= 128 && !/[^A-Za-z0-9._-]/.test(value);
    if (caller.aborted || !isIdentityActorId(actor) || !isPublicId(store) ||
      (directory ? directory.after !== undefined && !valid(directory.after) : !valid(operation))) return { kind: "unavailable" };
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
      }, directory, familyId).then((verified): CheckoutIntentState | CheckoutIntentDirectoryState => {
        if (!current()) return uncertain();
        if ("kind" in verified) return dispatched ? uncertain() : verified;
        const { outcome, expiresAt } = verified;
        if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return uncertain();
        if (directory) {
          if (outcome.kind !== "directory") return uncertain();
          const page = parseCustomerCheckoutIntentPage(outcome.page, actor, store, directory.after);
          return { kind: "directory", page, expiresAt };
        }
        if (outcome.kind === "recorded") {
          const receipt = parseCustomerCheckoutIntentReceipt(outcome.receipt, actor, store, operation, submitted);
          return { kind: "recorded", receipt, expiresAt };
        }
        if (outcome.kind === "conflict" && dispatched) return { kind: "conflict", expiresAt };
        if (outcome.kind === "selection-conflict" && dispatched) return { ...outcome, expiresAt };
        if (outcome.kind === "not-found" && submitted === undefined) return { kind: "not-found", expiresAt };
        return uncertain();
      });
      return await Promise.race([pending, stopped]);
    } catch { return uncertain(); }
    finally { signal.removeEventListener("abort", stop); }
  }
  async function exact(actor: string, store: string, operation: string, input: CustomerCheckoutReviewInput | undefined, signal: AbortSignal, familyId?: string): Promise<CheckoutIntentState> {
    const result = await execute(actor, store, operation, input, signal, undefined, familyId);
    return result.kind === "directory" ? { kind: "unavailable" } : result;
  }
  return {
    recordCheckoutIntent: (actor: string, store: string, operation: string, input: CustomerCheckoutReviewInput, signal: AbortSignal, familyId?: string) =>
      exact(actor, store, operation, input, signal, familyId),
    readCheckoutIntent: (actor: string, store: string, operation: string, signal: AbortSignal, familyId?: string) =>
      exact(actor, store, operation, undefined, signal, familyId),
    async listCheckoutIntents(actor: string, store: string, after: string | undefined, signal: AbortSignal, familyId?: string): Promise<CheckoutIntentDirectoryState> {
      const result = await execute(actor, store, "", undefined, signal, { after, ...(familyId === undefined ? {} : { familyId }) });
      return result.kind === "directory" ? result : { kind: result.kind === "signed-out" ? "signed-out" : "unavailable" };
    },
  };
}
