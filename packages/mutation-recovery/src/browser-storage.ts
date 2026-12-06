import { platformLock, type RecoveryStorage } from "./index.ts";

// Resolve browser APIs at use time, never at server rendering/import time.
// Native browser origin isolation is retained; no fallback on denial.
export const mutationRecoveryStorage: RecoveryStorage = Object.freeze({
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
