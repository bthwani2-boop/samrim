import { type CustomerCheckoutReview, type CustomerCheckoutReviewInput, validCustomerCheckoutReviewInput } from "@bthwani/dsh";
import { IdentityClientError } from "@bthwani/identity";

type ReviewState = { kind: "ready"; review: CustomerCheckoutReview } | { kind: "signed-out" | "unavailable" };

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
