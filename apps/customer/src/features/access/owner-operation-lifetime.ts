import { createHttpDeadline } from "@bthwani/http-json";
import { createIdentityExpiryClock } from "@bthwani/identity";

export type OwnerOperationClock = () => number;
type ConstrainExpiry = (expiresAt: number) => number;

// Customer owns its bounded local exchange, not the owner's business decision.
// Each exchange has one time anchor, one cancellation signal and one deadline.
// Recovery may shorten that deadline with admitted evidence; it cannot extend it.
// Retirement does not release any lock held by an uncooperative dependency.
export async function runCustomerOwnerOperation<T>(
  caller: AbortSignal,
  budgetMs: number,
  operation: (signal: AbortSignal, check: () => void, now: OwnerOperationClock, constrainExpiry: ConstrainExpiry) => Promise<T>,
  failure: (cause: unknown, interrupted: boolean, expired: boolean) => T,
  expiryOf: (value: T) => number | null = () => null,
): Promise<T> {
  const elapsedBudget = createHttpDeadline(budgetMs);
  const now = createIdentityExpiryClock();
  const deadline = new AbortController();
  const signal = AbortSignal.any([caller, deadline.signal]);
  let retired = false;
  let expired = false;
  let evidenceExpiry = Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const remaining = () => {
    if (retired) return 0;
    const elapsedRemaining = elapsedBudget.remaining();
    const instant = now();
    if (!Number.isFinite(instant)) return 0;
    return Math.min(elapsedRemaining, evidenceExpiry - instant);
  };
  const current = () => {
    if (remaining() <= 0) deadline.abort();
    return !signal.aborted;
  };
  const check = () => {
    current();
    signal.throwIfAborted();
  };
  const arm = () => {
    clearTimeout(timer);
    const left = remaining();
    if (left <= 0) deadline.abort();
    else timer = setTimeout(() => deadline.abort(), Math.ceil(left));
  };
  const constrainExpiry: ConstrainExpiry = expiresAt => {
    check();
    if (!Number.isFinite(expiresAt)) deadline.abort();
    signal.throwIfAborted();
    if (expiresAt < evidenceExpiry) {
      evidenceExpiry = expiresAt;
      check();
      arm();
    }
    check();
    return evidenceExpiry;
  };
  let interrupt!: () => void;
  const stopped = new Promise<{ kind: "stopped" }>(resolve => {
    interrupt = () => resolve({ kind: "stopped" });
    signal.addEventListener("abort", interrupt, { once: true });
  });
  try {
    check();
    arm();
    check();
    const completed = operation(signal, check, now, constrainExpiry).then(value => ({ kind: "completed", value }) as const);
    const settled = await Promise.race([completed, stopped]);
    check();
    if (settled.kind === "stopped") throw signal.reason;
    const expiry = expiryOf(settled.value);
    if (expiry !== null) {
      // A final expired receipt is distinct from transport interruption:
      // the feature decides its presentation/refusal, not the clock.
      if (!Number.isFinite(expiry) || expiry <= now()) {
        expired = true;
        deadline.abort();
        signal.throwIfAborted();
      }
      constrainExpiry(expiry);
    }
    check();
    return settled.value;
  } catch (cause) {
    return failure(cause, !current(), expired);
  } finally {
    retired = true;
    clearTimeout(timer);
    signal.removeEventListener("abort", interrupt);
  }
}
