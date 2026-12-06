import { createIdentityExpiryClock } from "@bthwani/identity";
import { type CancelEvidenceExpiry, scheduleCustomerEvidenceExpiry } from "./presentation-expiry.ts";

export type PrivatePresentationScope = Readonly<{
  admitExpiry: (expiresAt: number) => boolean;
  isCurrent: () => boolean;
}>;

// Each foreground entry owns its reads and their earliest verified deadline.
// Conceal and cancel before re-entering; a detached receipt cannot renew a
// successor. The UI supplies native visibility and its existing cleanup.
export function createPrivatePresentationScope(visible: () => boolean, start: (scope: PrivatePresentationScope) => () => void) {
  const now = createIdentityExpiryClock();
  let current: { stop: () => void } | null = null;
  let disposed = false;

  function hide() {
    const previous = current;
    current = null;
    previous?.stop();
  }
  function sync() {
    if (disposed || !visible()) { hide(); return; }
    if (current) return;
    let limit = Infinity;
    let cancelExpiry: CancelEvidenceExpiry | undefined;
    let cleanup: (() => void) | undefined;
    const entry = { stop: () => { cancelExpiry?.(); cleanup?.(); } };
    current = entry;
    function isCurrent() {
      return current === entry && !disposed && visible() && now() < limit;
    }
    function admitExpiry(expiresAt: number) {
      if (current !== entry || disposed) return false;
      if (!visible()) { hide(); return false; }
      if (!Number.isFinite(expiresAt)) { hide(); return false; }
      limit = Math.min(limit, expiresAt);
      cancelExpiry?.();
      cancelExpiry = scheduleCustomerEvidenceExpiry(now, limit, () => {
        if (current === entry) { hide(); sync(); }
      });
      return isCurrent();
    }
    cleanup = start({ admitExpiry, isCurrent });
    if (current !== entry) cleanup();
  }
  return {
    sync,
    hide,
    dispose() { disposed = true; hide(); },
  };
}
