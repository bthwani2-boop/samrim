/** Domain-neutral storage and exclusion only. Applications retain command
 * namespaces, fingerprints, settlement and owner admission. */
export type RecoveryLock = {
  <T>(key: string, action: () => Promise<T>): Promise<T>;
  <T>(key: string, signal: AbortSignal, action: () => Promise<T>): Promise<T>;
};
export type RecoveryStorage = Readonly<{
  read: (key: string) => Promise<string | null>;
  write: (key: string, value: string) => Promise<void>;
  remove: (key: string) => Promise<void>;
  lock: RecoveryLock;
  digest: (value: string) => Promise<string>;
  randomUUID: () => string;
}>;

const queues = new Map<string, Promise<void>>();

// Cancellation may prevent a pending action, but never release a held slot
// while a potentially durable write or dispatch is unresolved.
export async function withMutationRecoveryLock<T>(
  platform: "native" | "android" | "ios" | "web", key: string,
  action: () => Promise<T>, signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  const run = () => { signal?.throwIfAborted(); return action(); };
  if (platform === "web") {
    const locks = typeof window === "undefined" ? undefined : window.navigator?.locks;
    if (!locks) throw Error("MUTATION_RECOVERY_LOCK_UNAVAILABLE");
    return signal ? locks.request(key, { signal }, run) : locks.request(key, run);
  }
  if (platform !== "native" && platform !== "android" && platform !== "ios") {
    throw Error("MUTATION_RECOVERY_LOCK_UNAVAILABLE");
  }
  const result = (queues.get(key) ?? Promise.resolve()).then(run);
  const tail = result.then(() => undefined, () => undefined);
  queues.set(key, tail);
  void tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
  return result;
}

function platformLock(platform: "native" | "web"): RecoveryLock {
  return <T>(key: string, input: AbortSignal | (() => Promise<T>), action?: () => Promise<T>) => {
    if (typeof input === "function") return withMutationRecoveryLock(platform, key, input);
    if (!action) return Promise.reject(Error("MUTATION_RECOVERY_LOCK_UNAVAILABLE"));
    return withMutationRecoveryLock(platform, key, action, input);
  };
}
type NativeStore<K> = {
  readonly WHEN_UNLOCKED_THIS_DEVICE_ONLY: K;
  getItemAsync(key: string, options: { keychainAccessible: K }): Promise<string | null>;
  setItemAsync(key: string, value: string, options: { keychainAccessible: K }): Promise<void>;
  deleteItemAsync(key: string, options: { keychainAccessible: K }): Promise<void>;
};
type NativeCrypto<A> = {
  readonly CryptoDigestAlgorithm: { readonly SHA256: A };
  digestStringAsync(algorithm: A, value: string): Promise<string>;
  randomUUID(): string;
};

// Bind the original Expo APIs supplied by each app, preserving its native
// namespace and exact SecureStore accessibility.
export function createNativeRecoveryStorage<K, A>(store: NativeStore<K>, crypto: NativeCrypto<A>): RecoveryStorage {
  const secure = { keychainAccessible: store.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
  return Object.freeze({
    read: (key: string) => store.getItemAsync(key, secure),
    write: (key: string, value: string) => store.setItemAsync(key, value, secure),
    remove: (key: string) => store.deleteItemAsync(key, secure),
    lock: platformLock("native"),
    digest: (value: string) => crypto.digestStringAsync(crypto.CryptoDigestAlgorithm.SHA256, value),
    randomUUID: () => crypto.randomUUID(),
  });
}

// Resolve browser APIs at use time, never at server rendering/import time.
// Native browser origin isolation is retained; no fallback on denial.
export const browserRecoveryStorage: RecoveryStorage = Object.freeze({
  read: async (key: string) => window.localStorage.getItem(key),
  write: async (key: string, value: string) => { window.localStorage.setItem(key, value); },
  remove: async (key: string) => { window.localStorage.removeItem(key); },
  lock: platformLock("web"),
  digest: async (value: string) => {
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
    return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
  },
  randomUUID: () => crypto.randomUUID(),
});
