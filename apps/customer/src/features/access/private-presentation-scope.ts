import { createIdentityExpiryClock } from "@bthwani/identity";
import { type CancelEvidenceExpiry, scheduleCustomerEvidenceExpiry } from "./presentation-expiry.ts";

export type PrivatePresentationScope = Readonly<{
  admitExpiry: (expiresAt: number) => boolean;
  isCurrent: () => boolean;
}>;
type Idle = Readonly<{ kind: "idle" }>;
type Closed = Readonly<{ kind: "closed" }>;
type Evidence = { readonly expiresAt: number; cancel?: CancelEvidenceExpiry | undefined };
type Entry = {
  readonly kind: "entry";
  evidence?: Evidence | undefined;
  cleanup?: (() => void) | undefined;
};
type State = Idle | Entry | Closed;

// The presentation generation owns admission, timer replacement and retirement.
// No observation or cleanup may act for a generation it has superseded.
// Identity alone owns time; owner evidence can only narrow the current window.
export function createPrivatePresentationScope(
  visible: () => boolean,
  start: (scope: PrivatePresentationScope) => () => void,
  options: Readonly<{ onExpired?: () => void }> = {},
) {
  const now = createIdentityExpiryClock();
  let state: State = { kind: "idle" };
  const owns = (expected: State) => state === expected && expected.kind !== "closed";

  function foreground(expected: State) {
    if (!owns(expected)) return false;
    let active = false;
    try { active = visible(); } catch { /* An unavailable route cannot admit private data. */ }
    return owns(expected) && active;
  }

  function observe(expected: State) {
    if (!foreground(expected)) return;
    const instant = now();
    return owns(expected) && Number.isFinite(instant) ? instant : undefined;
  }

  function release(entry: Entry) {
    const cancel = entry.evidence?.cancel;
    const cleanup = entry.cleanup;
    entry.evidence = undefined;
    entry.cleanup = undefined;
    try { cancel?.(); }
    finally { cleanup?.(); }
  }

  function retire(expected: State, next: Idle | Closed) {
    if (!owns(expected)) return false;
    state = next;
    if (expected.kind === "entry") release(expected);
    return state === next;
  }

  function hide() {
    retire(state, { kind: "idle" });
  }

  function expired(entry: Entry, evidence: Evidence) {
    if (!owns(entry) || entry.evidence !== evidence) return;
    const next: Idle = { kind: "idle" };
    if (!retire(entry, next) || !foreground(next)) return;
    // Expiration is a withdrawal notification, not evidence of authority.
    // Automatic renewal requires a new admissible foreground observation.
    if (options.onExpired) options.onExpired();
    else sync();
  }

  function open(previous: Idle) {
    if (!owns(previous)) return;
    const entry: Entry = { kind: "entry" };
    state = entry;

    function isCurrent() {
      const instant = observe(entry);
      return instant !== undefined && owns(entry) &&
        instant < (entry.evidence?.expiresAt ?? Infinity);
    }

    function admitExpiry(expiresAt: number) {
      if (!owns(entry)) return false;
      const instant = observe(entry);
      if (!owns(entry)) return false;
      if (instant === undefined || !Number.isFinite(expiresAt)) {
        retire(entry, { kind: "idle" });
        return false;
      }
      const previous = entry.evidence;
      const evidence: Evidence = { expiresAt: Math.min(previous?.expiresAt ?? Infinity, expiresAt) };
      // Publish the reservation before canceling or arming a timer. A newer
      // reservation, hide or disposal always supersedes this admission.
      entry.evidence = evidence;
      previous?.cancel?.();
      if (!owns(entry) || entry.evidence !== evidence) return false;
      const cancel = scheduleCustomerEvidenceExpiry(now, evidence.expiresAt, () => expired(entry, evidence));
      if (!owns(entry) || entry.evidence !== evidence) {
        cancel();
        return false;
      }
      evidence.cancel = cancel;
      return isCurrent() && entry.evidence === evidence;
    }

    let cleanup: () => void;
    try {
      cleanup = start(Object.freeze({ admitExpiry, isCurrent }));
    } catch (error) {
      if (owns(entry)) retire(entry, { kind: "idle" });
      throw error;
    }
    if (owns(entry)) entry.cleanup = cleanup;
    else cleanup();
  }

  function sync() {
    const previous = state;
    const instant = observe(previous);
    if (!owns(previous)) return;
    if (instant === undefined) {
      retire(previous, { kind: "idle" });
      return;
    }
    if (previous.kind === "idle") open(previous);
    else if (previous.kind === "entry" && previous.evidence && instant >= previous.evidence.expiresAt) {
      expired(previous, previous.evidence);
    }
  }

  function isTimeValid(expiresAt?: number) {
    const previous = state;
    const instant = observe(previous);
    return instant !== undefined && owns(previous) &&
      (expiresAt === undefined || (Number.isFinite(expiresAt) && instant < expiresAt));
  }

  return {
    isTimeValid,
    sync,
    hide,
    dispose() { retire(state, { kind: "closed" }); },
  };
}
