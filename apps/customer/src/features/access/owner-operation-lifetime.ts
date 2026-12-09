import { createHttpDeadline } from "@bthwani/http-json";
import { createIdentityExpiryClock, identitySessionClock, type VerifiedIdentitySession } from "@bthwani/identity";

export type OwnerOperationClock = () => number;
export type ConstrainExpiry = (expiresAt: number, session?: VerifiedIdentitySession) => number;
type TimerReservation = { handle?: ReturnType<typeof setTimeout> | undefined };

// Customer owns one bounded local exchange, not the owner's business
// decision. All dispatch, evidence and settlement share the original HTTP
// budget and Identity time. Timers wake stalled work; they never admit it.
// Retiring callbacks does not release an uncooperative dependency's lock.
export async function runCustomerOwnerOperation<T>(
  caller: AbortSignal,
  budgetMs: number,
  operation: (signal: AbortSignal, check: () => void, now: OwnerOperationClock, constrainExpiry: ConstrainExpiry) => Promise<T>,
  failure: (cause: unknown, interrupted: boolean, expired: boolean) => T,
  expiryOf: (value: T) => number | null = () => null,
): Promise<T> {
  const elapsed = createHttpDeadline(budgetMs);
  const now = createIdentityExpiryClock();
  const controller = new AbortController();
  const signal = AbortSignal.any([caller, controller.signal]);
  let active = true;
  let expired = false;
  let evidenceExpiry = Infinity;
  const evidenceClocks = new Set<OwnerOperationClock>();
  let timer: TimerReservation | undefined;

  // Bracket the Identity observations with the original elapsed budget.
  // Time spent observing evidence cannot extend either cutoff. The full
  // observation interval is a conservative bound; uncertainty does not
  // establish a known owner expiry or a definitive owner refusal.
  function observeRemaining() {
    const before = elapsed.remaining();
    let instant = now();
    if (!Number.isFinite(instant) || instant < 0) return 0;
    for (const clock of evidenceClocks) {
      const sample = clock();
      if (!Number.isFinite(sample) || sample < 0) return 0;
      instant = Math.max(instant, sample);
    }
    const after = elapsed.remaining();
    if (instant >= evidenceExpiry) expired = true;
    const observationCost = Math.max(0, before - after);
    return Math.min(after, evidenceExpiry - instant - observationCost);
  }

  function admit() {
    if (!(observeRemaining() > 0)) controller.abort();
    return !signal.aborted;
  }

  function check() {
    if (!active) controller.abort();
    else admit();
    signal.throwIfAborted();
  }

  function clearReservation(reservation: TimerReservation | undefined) {
    if (reservation?.handle !== undefined) clearTimeout(reservation.handle);
  }

  function arm() {
    const previous = timer;
    const next: TimerReservation = {};
    timer = next;
    clearReservation(previous);
    if (!active || timer !== next || signal.aborted) return;
    const left = observeRemaining();
    if (!active || timer !== next || signal.aborted) return;
    if (!(left > 0)) {
      controller.abort();
      return;
    }
    const handle = setTimeout(() => {
      if (active && timer === next) controller.abort();
    }, Math.ceil(left));
    if (!active || timer !== next || signal.aborted) {
      clearTimeout(handle);
      return;
    }
    next.handle = handle;
  }

  const constrainExpiry: ConstrainExpiry = (expiresAt, session) => {
    check();
    if (!Number.isFinite(expiresAt)) {
      controller.abort();
      signal.throwIfAborted();
    }
    // Every admitted evidence source remains independently binding.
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

  let outcome: { ok: true; value: T } | { ok: false; cause: unknown };
  try {
    check();
    arm();
    check();
    const completed = operation(signal, check, now, constrainExpiry)
      .then(value => ({ kind: "completed", value }) as const);
    const settled = await Promise.race([completed, stopped]);
    check();
    if (settled.kind === "stopped") throw signal.reason;
    const expiry = expiryOf(settled.value);
    // Final and intermediate evidence use exactly the same admission.
    // Invalid raw expiry is not proof of an expired Identity session.
    if (expiry !== null) constrainExpiry(expiry);
    check();
    outcome = { ok: true, value: settled.value };
  } catch (cause) {
    outcome = { ok: false, cause };
  } finally {
    active = false;
    const previous = timer;
    timer = undefined;
    try { clearReservation(previous); }
    finally { signal.removeEventListener("abort", interrupt); }
  }

  // The final observation happens after callback retirement, and its elapsed
  // sample is taken after Identity evidence rather than before it.
  const admitted = admit();
  if (!outcome.ok) return failure(outcome.cause, !admitted, expired);
  if (!admitted) return failure(signal.reason, true, expired);
  return outcome.value;
}
