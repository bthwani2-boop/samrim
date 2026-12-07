import { createIdentityExpiryClock } from "@bthwani/identity";
import { type CancelEvidenceExpiry, scheduleCustomerEvidenceExpiry } from "./presentation-expiry.ts";

export type PrivatePresentationScope = Readonly<{
  admitExpiry: (expiresAt: number) => boolean;
  isCurrent: () => boolean;
}>;

type Idle = Readonly<{ kind: "idle" }>;
type Entry = Readonly<{ kind: "entry"; reconcile: (instant: number) => void; stop: () => void }>;
type Closed = Readonly<{ kind: "closed" }>;
type State = Idle | Entry | Closed;

// One presentation generation owns its reads and earliest admitted evidence.
// A native timer is a wake-up, not authority: foreground reconciliation must
// retire the same expired generation even if the timer has not executed.
export function createPrivatePresentationScope(
  visible: () => boolean,
  start: (scope: PrivatePresentationScope) => () => void,
  options: Readonly<{ onExpired?: () => void }> = {},
) {
  const now = createIdentityExpiryClock();
  let state: State = { kind: "idle" };

  function owns(expected: State) {
    return state === expected;
  }

  function retire(next: Idle | Closed) {
    if (state.kind === "closed") return;
    const previous = state;
    state = next;
    if (previous.kind === "entry") previous.stop();
  }

  function hide() {
    retire({ kind: "idle" });
  }

  function sync() {
    if (state.kind === "closed") return;
    const instant = now();
    if (!visible() || !Number.isFinite(instant)) {
      hide();
      return;
    }
    if (state.kind === "entry") {
      state.reconcile(instant);
      return;
    }
    open();
  }

  function open() {
    let limit = Infinity;
    let cancelExpiry: CancelEvidenceExpiry | undefined;
    let cleanup: (() => void) | undefined;
    const entry: Entry = {
      kind: "entry",
      reconcile(instant) {
        if (instant >= limit) expired();
      },
      stop() {
        cancelExpiry?.();
        cleanup?.();
      },
    };
    state = entry;

    function isCurrent() {
      if (!owns(entry) || !visible()) return false;
      const instant = now();
      return Number.isFinite(instant) && instant < limit;
    }

    function expired() {
      if (!owns(entry)) return;
      const retirement: Idle = { kind: "idle" };
      retire(retirement);
      // Both timer and foreground reconciliation use this retirement token.
      // Reentrant hide, disposal or successor admission supersedes renewal.
      if (!owns(retirement) || !visible()) return;
      if (options.onExpired) options.onExpired();
      else sync();
    }

    function admitExpiry(expiresAt: number) {
      if (!owns(entry)) return false;
      if (!visible() || !Number.isFinite(now()) || !Number.isFinite(expiresAt)) {
        hide();
        return false;
      }
      limit = Math.min(limit, expiresAt);
      cancelExpiry?.();
      cancelExpiry = scheduleCustomerEvidenceExpiry(now, limit, expired);
      return isCurrent();
    }

    try {
      cleanup = start({ admitExpiry, isCurrent });
    } catch (error) {
      if (owns(entry)) hide();
      throw error;
    }
    if (!owns(entry)) cleanup();
  }

  function isTimeValid(expiresAt?: number) {
    const instant = now();
    return state.kind !== "closed" && visible() && Number.isFinite(instant) &&
      (expiresAt === undefined || (Number.isFinite(expiresAt) && instant < expiresAt));
  }

  return {
    isTimeValid,
    sync,
    hide,
    dispose() { retire({ kind: "closed" }); },
  };
}
