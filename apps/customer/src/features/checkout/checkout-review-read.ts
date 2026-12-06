import { type CustomerCheckoutReview, type CustomerCheckoutReviewInput, DshPublicError, isPublicId, validCustomerCheckoutReviewInput, reviewCurrentCustomerCheckout } from "@bthwani/dsh";
import { isIdentitySessionDenied } from "@bthwani/identity";
import type { createCustomerNativeSession } from "../access/customer-native-session.ts";

// Presentation recovery for the finite conflict codes admitted by the DSH SDK.
export const checkoutConflictRecovery = {
  CART_VERSION_CONFLICT: { target: "cart", message: "تغيّرت نسخة السلة. حدّث السلة قبل المراجعة." },
  CART_EMPTY_OR_TOO_LARGE: { target: "cart", message: "السلة فارغة أو تتجاوز الحد المسموح. راجع محتوياتها." },
  CART_LINE_UNAVAILABLE: { target: "cart", message: "أحد بنود السلة لم يعد متاحًا. راجع محتوياتها." },
  MERCHANDISE_AMOUNT_OUT_OF_RANGE: { target: "cart", message: "قيمة البضائع خارج النطاق المسموح. راجع محتويات السلة." },
  SALES_CHANNEL_NOT_ELIGIBLE: { target: "channel", message: "قناة البيع المختارة غير مؤهلة. أعد اختيار القناة." },
  ADDRESS_OR_SERVICEABILITY_UNAVAILABLE: { target: "address", message: "العنوان أو نطاق الخدمة لم يعد متاحًا. حدّث العناوين." },
  ADDRESS_VERSION_CONFLICT: { target: "address", message: "تغيّرت نسخة العنوان. حدّث العناوين واختر من جديد." },
} as const;
export type CheckoutReviewConflict = keyof typeof checkoutConflictRecovery;
export type CheckoutReviewOwnerOutcome = { kind: "ready"; review: CustomerCheckoutReview } |
  { kind: "conflict"; code: CheckoutReviewConflict } | { kind: "unavailable" };
type VerifiedOutcome = Extract<CheckoutReviewOwnerOutcome, { kind: "ready" | "conflict" }> & { expiresAt: number };
type ReviewState = VerifiedOutcome | { kind: "unavailable" | "signed-out" };

function isCheckoutReviewConflict(code: unknown): code is CheckoutReviewConflict {
  return typeof code === "string" && Object.hasOwn(checkoutConflictRecovery, code);
}

export function checkoutReviewFailure(error: unknown): CheckoutReviewOwnerOutcome {
  return error instanceof DshPublicError && error.status === 409 && isCheckoutReviewConflict(error.code)
    ? { kind: "conflict", code: error.code } : { kind: "unavailable" };
}

// Snapshot before dispatch. One monotonic budget covers Identity, DSH and
// readback; one absolute Identity expiry bounds the admitted presentation.
export async function runCheckoutReview(actor: string, store: string, input: CustomerCheckoutReviewInput, caller: AbortSignal,
  operation: (submitted: CustomerCheckoutReviewInput, signal: AbortSignal) => Promise<ReviewState>): Promise<ReviewState> {
  const unavailable = { kind: "unavailable" } as const;
  if (caller.aborted || typeof actor !== "string" || !actor || typeof store !== "string" ||
      !isPublicId(store)) return unavailable;
  const cutoff = performance.now() + 12000;
  const deadline = new AbortController();
  const signal = AbortSignal.any([caller, deadline.signal]);
  const current = () => {
    if (performance.now() >= cutoff) deadline.abort();
    return !signal.aborted;
  };
  let interrupt!: () => void;
  const stopped = new Promise<ReviewState>(resolve => {
    interrupt = () => resolve(unavailable);
    signal.addEventListener("abort", interrupt, { once: true });
  });
  const timer = setTimeout(() => deadline.abort(), 12000);
  try {
    if (!validCustomerCheckoutReviewInput(input)) return unavailable;
    const submitted = Object.freeze({ ...input });
    if (!validCustomerCheckoutReviewInput(submitted) || !current()) return unavailable;
    const result = await Promise.race([operation(submitted, signal), stopped]);
    if (!current()) return unavailable;
    if ((result.kind === "ready" || result.kind === "conflict") &&
        (!Number.isFinite(result.expiresAt) || result.expiresAt <= Date.now())) return unavailable;
    return result;
  } catch (error) {
    // Commerce errors and expired evidence are never proof of Identity session loss.
    if (current() && isIdentitySessionDenied(error)) return { kind: "signed-out" };
    return unavailable;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", interrupt);
  }
}

/** Native review preserves Identity readback and rejects browser families before dispatch. */
export function createNativeCheckoutReview(origin: string | null, withRead: ReturnType<typeof createCustomerNativeSession>["withRead"]) {
  return function readCheckoutReview(actor: string, store: string, input: CustomerCheckoutReviewInput, signal: AbortSignal, familyId?: string) {
    return runCheckoutReview(actor, store, input, signal, async (submitted, lifetime) => {
      if (familyId !== undefined) return { kind: "signed-out" };
      if (!origin) return { kind: "unavailable" };
      const result = await withRead(lifetime, async bearer => {
        // Preserve the Identity readback even if the commerce exchange fails.
        try {
          const review = await reviewCurrentCustomerCheckout(origin, bearer, actor, store, submitted, lifetime);
          return { actorId: review.actorId, outcome: { kind: "ready", review } as CheckoutReviewOwnerOutcome };
        } catch (error) {
          return { actorId: actor, outcome: checkoutReviewFailure(error) };
        }
      }, actor);
      lifetime.throwIfAborted();
      if (result.kind !== "ready") return result;
      const outcome = result.value.outcome;
      return outcome.kind === "unavailable" ? outcome : { ...outcome, expiresAt: result.expiresAt };
    });
  }
}
