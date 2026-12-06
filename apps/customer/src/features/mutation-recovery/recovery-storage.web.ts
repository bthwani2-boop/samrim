import { browserRecoveryStorage, withBrowserRecoveryLock } from "@bthwani/recovery-lock";
import type { MutationRecoveryPort } from "./mutation-recovery";

// Metro selects the browser adapter; the recovery owner retains settlement.
export const customerRecoveryStorage: MutationRecoveryPort = Object.freeze({
  ...browserRecoveryStorage,
  lock: withBrowserRecoveryLock,
});
