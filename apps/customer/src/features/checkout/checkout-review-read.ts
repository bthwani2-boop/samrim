import { type CustomerCheckoutReview, type CustomerCheckoutReviewInput, DshPublicError, validCustomerCheckoutReviewInput } from "@bthwani/dsh";
import { IdentityClientError } from "@bthwani/identity";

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
type ReviewState = CheckoutReviewOwnerOutcome | { kind: "signed-out" };

export function isCheckoutReviewConflict(code: unknown): code is CheckoutReviewConflict {
  return typeof code === "string" && Object.hasOwn(checkoutConflictRecovery, code);
}

export function checkoutReviewFailure(error: unknown): CheckoutReviewOwnerOutcome {
  return error instanceof DshPublicError && error.status === 409 && isCheckoutReviewConflict(error.code)
    ? { kind: "conflict", code: error.code } : { kind: "unavailable" };
}

export function parseCheckoutReviewConflict(body: unknown): CheckoutReviewOwnerOutcome {
  if (typeof body !== "object" || body === null || Array.isArray(body) ||
      Object.keys(body).length !== 1 || !Object.hasOwn(body, "error")) return { kind: "unavailable" };
  const code = (body as { error: unknown }).error;
  return isCheckoutReviewConflict(code) ? { kind: "conflict", code } : { kind: "unavailable" };
}

export function checkoutOwnerOrigin(platform: string, physical: boolean, identity: string | undefined, owner: string | undefined): string | null {
  if (platform !== "android" || physical !== false || !identity || !owner ||
      !/^http:\/\/10\.0\.2\.2:[1-9][0-9]{0,4}$/.test(identity) ||
      !/^http:\/\/10\.0\.2\.2:[1-9][0-9]{0,4}$/.test(owner)) return null;
  try {
    const i = new URL(identity), d = new URL(owner);
    return i.origin === identity && d.origin === owner && i.port !== d.port ? owner : null;
  } catch { return null; }
}

// Snapshot the command before admission. One lifetime covers Identity, DSH and readback.
export async function runCheckoutReview(actor: string, store: string, input: CustomerCheckoutReviewInput, caller: AbortSignal,
  operation: (submitted: CustomerCheckoutReviewInput, signal: AbortSignal) => Promise<ReviewState>): Promise<ReviewState> {
  if (caller.aborted || typeof actor !== "string" || !actor || typeof store !== "string" ||
      !/^[a-z0-9-]{1,64}$/.test(store) || !validCustomerCheckoutReviewInput(input)) return { kind: "unavailable" };
  const submitted = Object.freeze({ ...input });
  if (!validCustomerCheckoutReviewInput(submitted)) return { kind: "unavailable" };
  const deadline = new AbortController();
  const signal = AbortSignal.any([caller, deadline.signal]);
  let interrupt!: () => void;
  const stopped = new Promise<ReviewState>(resolve => {
    interrupt = () => resolve({ kind: "unavailable" });
    signal.addEventListener("abort", interrupt, { once: true });
  });
  const timer = setTimeout(() => deadline.abort(), 12000);
  try {
    signal.throwIfAborted();
    const result = await Promise.race([operation(submitted, signal), stopped]);
    return signal.aborted ? { kind: "unavailable" } : result;
  } catch (error) {
    // Commerce errors are never proof of Identity session loss.
    if (!signal.aborted && error instanceof IdentityClientError &&
        error.status === 401 && error.code === "UNAUTHORIZED") return { kind: "signed-out" };
    return { kind: "unavailable" };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", interrupt);
  }
}
