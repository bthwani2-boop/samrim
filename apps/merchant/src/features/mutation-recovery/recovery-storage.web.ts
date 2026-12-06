import { withMutationRecoveryLock } from "./recovery-lock";
import type { MutationRecoveryStorage } from "./recovery-storage";

// Browser recovery is origin-scoped. Do not fall back to in-memory storage
// or a per-tab lock if the browser refuses durable storage or locking.
export const mutationRecoveryStorage: MutationRecoveryStorage = {
  read: async key => window.localStorage.getItem(key),
  write: async (key, value) => { window.localStorage.setItem(key, value); },
  remove: async key => { window.localStorage.removeItem(key); },
  lock: (key, action) => withMutationRecoveryLock("web", key, action),
  digest: async value => {
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
    return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
  },
  randomUUID: () => crypto.randomUUID(),
};
