import { createHttpDeadline } from "@bthwani/http-json";
import { createIdentityExpiryClock, identitySessionClock, type VerifiedIdentitySession } from "@bthwani/identity";

export type OwnerOperationClock = () => number;
export type ConstrainExpiry = (expiresAt: number, session?: VerifiedIdentitySession) => number;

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
  const evidenceClocks = new Set<OwnerOperationClock>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const remaining = () => {
    if (retired) return 0;
    const elapsedRemaining = elapsedBudget.remaining();
    let instant = now();
    if (!Number.isFinite(instant) || instant < 0) return 0;
    for (const clock of evidenceClocks) {
      const sample = clock();
      if (!Number.isFinite(sample) || sample < 0) return 0;
      instant = Math.max(instant, sample);
    }
    if (instant >= evidenceExpiry) expired = true;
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
  const constrainExpiry: ConstrainExpiry = (expiresAt, session) => {
    check();
    if (!Number.isFinite(expiresAt)) deadline.abort();
    signal.throwIfAborted();
    // Receipt clocks can include this operation's original clock. Retain
    // them separately rather than creating a recursive time dependency.
    if (session) evidenceClocks.add(identitySessionClock(session));
    evidenceExpiry = Math.min(evidenceExpiry, expiresAt);
    check();
    arm();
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
