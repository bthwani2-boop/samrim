import { createIdentityExpiryClock } from "@bthwani/identity";
import { type CancelEvidenceExpiry, scheduleCustomerEvidenceExpiry } from "./presentation-expiry.ts";

export type PrivatePresentationScope = Readonly<{
  admitExpiry: (expiresAt: number) => boolean;
  isCurrent: () => boolean;
}>;

// Foreground entries own their reads and earliest admitted evidence deadline.
// Identity supplies the time authority for entry, settlement and renewal.
// An invalid clock retires the presentation rather than restarting reads.
export function createPrivatePresentationScope(
  visible: () => boolean,
  start: (scope: PrivatePresentationScope) => () => void,
  options: Readonly<{ onExpired?: () => void }> = {},
) {
  const now = createIdentityExpiryClock();
  let current: { stop: () => void } | null = null;
  let disposed = false;

  function hide() {
    const previous = current;
    current = null;
    previous?.stop();
  }

  function sync() {
    if (disposed || !visible() || !Number.isFinite(now())) {
      hide();
      return;
    }
    if (current) return;
    let limit = Infinity;
    let cancelExpiry: CancelEvidenceExpiry | undefined;
    let cleanup: (() => void) | undefined;
    const entry = {
      stop() {
        cancelExpiry?.();
        cleanup?.();
      },
    };
    current = entry;

    function isCurrent() {
      if (current !== entry || disposed || !visible()) return false;
      const instant = now();
      return Number.isFinite(instant) && instant < limit;
    }

    function admitExpiry(expiresAt: number) {
      if (current !== entry || disposed) return false;
      if (!visible() || !Number.isFinite(now()) || !Number.isFinite(expiresAt)) {
        hide();
        return false;
      }
      limit = Math.min(limit, expiresAt);
      cancelExpiry?.();
      cancelExpiry = scheduleCustomerEvidenceExpiry(now, limit, () => {
        if (current === entry) {
          hide();
          if (current || disposed || !visible()) return;
          // A consumer that requires explicit refresh may report retirement
          // instead of automatically opening another owner read.
          if (options.onExpired) options.onExpired();
          else sync();
        }
      });
      return isCurrent();
    }

    try {
      cleanup = start({ admitExpiry, isCurrent });
    } catch (error) {
      if (current === entry) hide();
      throw error;
    }
    if (current !== entry) cleanup();
  }

  function isTimeValid(expiresAt?: number) {
    const instant = now();
    return !disposed && visible() && Number.isFinite(instant) &&
      (expiresAt === undefined || (Number.isFinite(expiresAt) && instant < expiresAt));
  }

  return {
    isTimeValid,
    sync,
    hide,
    dispose() { disposed = true; hide(); },
  };
}
