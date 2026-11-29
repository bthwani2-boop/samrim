import { type CustomerCheckoutReview, type CustomerCheckoutReviewInput, DshPublicError, validCustomerCheckoutReviewInput } from "@bthwani/dsh";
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

// Snapshot the scalar command before any asynchronous admission. One lifetime
// covers Identity, DSH and readback; late data never reaches the consumer.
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
    if (!signal.aborted && (error instanceof IdentityClientError || error instanceof DshPublicError) &&
        [401, 403].includes(error.status)) return { kind: "signed-out" };
    return { kind: "unavailable" };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", interrupt);
  }
}
