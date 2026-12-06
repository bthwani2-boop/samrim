import { withLockedRecoveryGeneration } from "@bthwani/recovery-lock";

export type MerchantCommandJournalPort = Readonly<{
  read: (key: string) => Promise<string | null>;
  write: (key: string, raw: string | null) => Promise<void>;
  lock: <T>(key: string, action: () => Promise<T>) => Promise<T>;
}>;

export type MerchantCommandRecoveryPort = MerchantCommandJournalPort & Readonly<{
  digest: (value: string) => Promise<string>;
  randomUUID: () => string;
}>;

export class MerchantJournalError extends Error {
  constructor(readonly reason: "CHANGED" | "UNCONFIRMED", prefix: string) {
    super(prefix + "_" + reason);
    this.name = "MerchantJournalError";
  }
}

export type MerchantCommandJournal<T> = Readonly<{
  attempt: T | null;
  confirm: (signal?: AbortSignal) => Promise<void>;
  replace: (next: T | null, signal?: AbortSignal) => Promise<void>;
}>;

/** Merchant supplies its domain capture and original error semantics.
 * The shared locked generation owns all durable transition mechanics. */
export async function withMerchantCommandJournal<T, R>(
  port: MerchantCommandJournalPort, key: string, parse: (raw: string | null) => T | null,
  action: (journal: MerchantCommandJournal<T>) => Promise<R>, prefix = "RECOVERY",
): Promise<R> {
  return port.lock(key, () => withLockedRecoveryGeneration<T, R>({
    read: () => port.read(key),
    write: raw => port.write(key, raw),
    capture: parse,
    encode: next => JSON.stringify(next),
    check: () => {},
    changed: () => new MerchantJournalError("CHANGED", prefix),
    unconfirmed: () => new MerchantJournalError("UNCONFIRMED", prefix),
  }, generation => action(Object.freeze({
    get attempt() { return generation.attempt; },
    confirm: (signal?: AbortSignal) => generation.confirm(() => signal?.throwIfAborted()),
    replace: (next: T | null, signal?: AbortSignal) => generation.replace(next, () => signal?.throwIfAborted()),
  }))));
}
