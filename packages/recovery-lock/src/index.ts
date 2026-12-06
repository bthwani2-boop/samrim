/** Recovery exclusion is local to the actual storage namespace and runtime.
 * Cancellation never releases a slot before an admitted durable effect settles. */
const nativeTails = new Map<string, Promise<void>>();

export async function withNativeRecoveryLock<T>(platform: string, key: string, signal: AbortSignal | undefined, action: () => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  if (platform !== "android" && platform !== "ios") throw Error("MUTATION_RECOVERY_LOCK_UNAVAILABLE");
  const result = (nativeTails.get(key) ?? Promise.resolve()).then(() => {
    signal?.throwIfAborted();
    return action();
  });
  const tail = result.then(() => undefined, () => undefined);
  nativeTails.set(key, tail);
  void tail.then(() => { if (nativeTails.get(key) === tail) nativeTails.delete(key); });
  return result;
}

/** The browser owns cross-document exclusion; never substitute a local queue. */
export async function withBrowserRecoveryLock<T>(key: string, signal: AbortSignal | undefined, action: () => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  if (typeof navigator === "undefined" || !navigator.locks) throw Error("MUTATION_RECOVERY_LOCK_UNAVAILABLE");
  return navigator.locks.request(key, signal ? { signal } : {}, () => {
    signal?.throwIfAborted();
    return action();
  });
}
