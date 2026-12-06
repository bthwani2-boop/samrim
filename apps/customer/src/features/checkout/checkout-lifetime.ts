import { createIdentityExpiryClock } from "@bthwani/identity";

const checkoutBudgetMs = 12_000;

// One checkout operation lifetime, including final owner projection. The
// native timer retires an uncooperative dependency; the monotonic cutoff
// also retires it when timer callbacks are delayed. An elapsed Identity
// expiry cannot regain authority after a backward wall-clock correction.
export async function runCheckoutLifetime<T>(
  caller: AbortSignal,
  operation: (signal: AbortSignal, check: () => void) => Promise<T>,
  expiryOf: (result: T) => number | null,
  failure: (cause: unknown, interrupted: boolean) => T,
): Promise<T> {
  const start = performance.now();
  const now = createIdentityExpiryClock();
  const deadline = new AbortController();
  const signal = AbortSignal.any([caller, deadline.signal]);
  const current = () => {
    const elapsed = performance.now() - start;
    if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed >= checkoutBudgetMs || !Number.isFinite(now())) deadline.abort();
    return !signal.aborted;
  };
  const check = () => {
    current();
    signal.throwIfAborted();
  };
  let interrupt!: () => void;
  const stopped = new Promise<{ kind: "stopped" }>(resolve => {
    interrupt = () => resolve({ kind: "stopped" });
    signal.addEventListener("abort", interrupt, { once: true });
  });
  const timer = setTimeout(() => deadline.abort(), checkoutBudgetMs);
  try {
    check();
    const completed = operation(signal, check).then(value => ({ kind: "completed", value }) as const);
    const settled = await Promise.race([completed, stopped]);
    if (settled.kind === "stopped") return failure(signal.reason, true);
    check();
    const result = settled.value;
    const expiry = expiryOf(result);
    if (expiry !== null && (!Number.isFinite(expiry) || expiry <= now())) {
      return failure(undefined, true);
    }
    return result;
  } catch (cause) {
    return failure(cause, !current());
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", interrupt);
  }
}
