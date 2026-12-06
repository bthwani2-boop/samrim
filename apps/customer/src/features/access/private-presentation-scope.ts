import { createIdentityExpiryClock } from "@bthwani/identity";
import { type CancelEvidenceExpiry, scheduleCustomerEvidenceExpiry } from "./presentation-expiry.ts";

export type PrivatePresentationScope = Readonly<{
  admitExpiry: (expiresAt: number) => boolean;
  isCurrent: () => boolean;
}>;

type Idle = Readonly<{ kind: "idle" }>;
type Entry = Readonly<{ kind: "entry"; stop: () => void }>;
type Closed = Readonly<{ kind: "closed" }>;

// One presentation generation owns its reads and earliest admitted evidence.
// Retiring it installs a new idle identity before calling consumer cleanup.
// A reentrant open, hide or dispose invalidates that retirement's renewal.
export function createPrivatePresentationScope(
  visible: () => boolean,
  start: (scope: PrivatePresentationScope) => () => void,
  options: Readonly<{ onExpired?: () => void }> = {},
) {
  const now = createIdentityExpiryClock();
  let state: Idle | Entry | Closed = { kind: "idle" };

  function owns(expected: Idle | Entry | Closed) {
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
    if (!visible() || !Number.isFinite(now())) {
      hide();
      return;
    }
    if (state.kind !== "idle") return;
    let limit = Infinity;
    let cancelExpiry: CancelEvidenceExpiry | undefined;
    let cleanup: (() => void) | undefined;
    const entry: Entry = {
      kind: "entry",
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
      // An empty slot does not establish ownership. Only this exact
      // retirement may notify or reopen after consumer cleanup.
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
