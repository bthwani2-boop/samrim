/** One elapsed-time admission interval for a device read. A failed sample
 * permanently retires the interval; timer delivery never restores admission.
 * The caller retains its operation scope, timer and cancellation ownership. */
export function createDeviceReadWindow(budgetMs: number): () => boolean {
  const start = performance.now();
  let last = start;
  let retired = !Number.isFinite(start) || start < 0 ||
    !Number.isFinite(budgetMs) || budgetMs <= 0;
  return () => {
    if (retired) return false;
    const now = performance.now();
    if (!Number.isFinite(now) || now < last || now - start >= budgetMs) {
      retired = true;
      return false;
    }
    last = now;
    return true;
  };
}
