// Presentation only: the owner supplies the evidence expiry and Identity owns
// the monotonic time anchor. One cancellable scheduler handles platform timer
// bounds and delayed callbacks; it cannot extend or create owner authority.
export type CancelEvidenceExpiry = () => void;
export function scheduleCustomerEvidenceExpiry(
  now: () => number,
  expiresAt: number,
  expire: () => void,
  signal?: AbortSignal,
): CancelEvidenceExpiry {
  let active = !signal?.aborted;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    active = false;
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  };
  const remaining = () => {
    const instant = now();
    return Number.isFinite(instant) && Number.isFinite(expiresAt) ? Math.max(0, expiresAt - instant) : 0;
  };
  const arm = () => {
    if (!active) return;
    timer = setTimeout(() => {
      if (!active) return;
      if (remaining() > 0) { arm(); return; }
      cancel();
      expire();
    }, Math.min(2_147_483_647, Math.ceil(remaining())));
  };
  if (active) {
    signal?.addEventListener("abort", cancel, { once: true });
    arm();
  }
  return cancel;
}
