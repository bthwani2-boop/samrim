import { runCustomerOwnerOperation } from "../access/owner-operation-lifetime.ts";

const checkoutBudgetMs = 12_000;

// Checkout retains its operation-specific result/expiry semantics; the
// shared Customer lifetime owns elapsed time, cancellation and retirement.
export function runCheckoutLifetime<T>(
  caller: AbortSignal,
  operation: (signal: AbortSignal, check: () => void) => Promise<T>,
  expiryOf: (result: T) => number | null,
  failure: (cause: unknown, interrupted: boolean) => T,
): Promise<T> {
  return runCustomerOwnerOperation(caller, checkoutBudgetMs, operation, failure, (result, now) => {
    const expiry = expiryOf(result);
    return expiry !== null && (!Number.isFinite(expiry) || expiry <= now()) ? failure(undefined, true) : result;
  });
}
