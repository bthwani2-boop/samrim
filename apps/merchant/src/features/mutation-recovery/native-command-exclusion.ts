// Native Merchant command claims share one process-local exclusion domain.
// Browser claims use the browser's original cross-tab LockManager directly.
const commandTails = new Map<string, Promise<void>>();

export async function withNativeMerchantCommand<T>(platform: string, key: string, action: () => Promise<T>): Promise<T> {
  if (platform !== "android" && platform !== "ios") throw Error("MUTATION_RECOVERY_LOCK_UNAVAILABLE");
  const result = (commandTails.get(key) ?? Promise.resolve()).then(action);
  const tail = result.then(() => undefined, () => undefined);
  commandTails.set(key, tail);
  void tail.then(() => { if (commandTails.get(key) === tail) commandTails.delete(key); });
  return result;
}
