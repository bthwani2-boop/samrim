import type { MutationRecoveryPort } from "./recovery-core.ts";

// Browser storage and locking remain origin-scoped native platform facilities.
// No fallback to a per-tab in-memory lock or storage on browser failure.
export const mutationRecoveryStorage: MutationRecoveryPort = {
  read: async key => window.localStorage.getItem(key),
  write: async (key, value) => { window.localStorage.setItem(key, value); },
  remove: async key => { window.localStorage.removeItem(key); },
  lock: (key, signal, action) => {
    if (!window.navigator.locks) return Promise.reject(Error("MUTATION_RECOVERY_LOCK_UNAVAILABLE"));
    return window.navigator.locks.request(key, { signal }, action);
  },
  digest: async value => {
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
    return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
  },
  randomUUID: () => crypto.randomUUID(),
};
