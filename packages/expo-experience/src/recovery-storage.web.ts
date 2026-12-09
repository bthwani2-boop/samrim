import { browserRecoveryStorage, type RecoveryStorage, withBrowserRecoveryLock } from "@bthwani/recovery-lock";

// Metro's browser condition and Node's default resolve this web-only port.
// No native credential module is loaded and there is no fallback storage.
export const mobileRecoveryStorage: RecoveryStorage = Object.freeze({
  ...browserRecoveryStorage,
  lock: <T>(key: string, action: () => Promise<T>, signal?: AbortSignal) =>
    withBrowserRecoveryLock(key, signal, action),
});
