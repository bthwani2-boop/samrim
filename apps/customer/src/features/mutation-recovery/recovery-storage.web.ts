import { withBrowserRecoveryLock } from "@bthwani/recovery-lock";
import type { MutationRecoveryPort } from "./mutation-recovery";

// Metro selects this original browser transport for every Customer journal.
// Web Locks retains the exclusion until the actual callback completes.
export const customerRecoveryStorage: MutationRecoveryPort = Object.freeze({
  read: async (key: string) => window.localStorage.getItem(key),
  write: async (key: string, value: string) => { window.localStorage.setItem(key, value); },
  remove: async (key: string) => { window.localStorage.removeItem(key); },
  lock: withBrowserRecoveryLock,
  digest: async (value: string) => {
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
    return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
  },
  randomUUID: () => crypto.randomUUID(),
});
