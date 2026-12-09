import { withLockedRecoveryGeneration } from "@bthwani/recovery-lock";

export type MerchantCommandJournalPort = Readonly<{
  read: (key: string) => Promise<string | null>;
  write: (key: string, raw: string | null) => Promise<void>;
  lock: <T>(key: string, action: () => Promise<T>, signal?: AbortSignal) => Promise<T>;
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

type VisitOptions = Readonly<{ prefix?: string; signal?: AbortSignal }>;

/** A caller-bound observation/claim admits the entire lock visit, including
 * final durable readback and lock release. An already dispatched command may
 * instead retain a settlement visit independent of presentation cancellation;
 * its initiating transitions still require their own signal. The shared
 * generation remains the sole writer and readback authority. */
export async function withMerchantCommandJournal<T, R>(
  port: MerchantCommandJournalPort, key: string, parse: (raw: string | null) => T | null,
  action: (journal: MerchantCommandJournal<T>) => Promise<R>, options: VisitOptions = {},
): Promise<R> {
  const { prefix = "RECOVERY", signal } = options;
  const check = () => signal?.throwIfAborted();
  check();
  const result = await port.lock(key, () => withLockedRecoveryGeneration<T, R>({
    read: () => port.read(key),
    write: raw => port.write(key, raw),
    capture: parse,
    encode: next => JSON.stringify(next),
    check,
    changed: () => new MerchantJournalError("CHANGED", prefix),
    unconfirmed: () => new MerchantJournalError("UNCONFIRMED", prefix),
  }, generation => action(Object.freeze({
    get attempt() { return generation.attempt; },
    confirm: (transitionSignal?: AbortSignal) => generation.confirm(() => transitionSignal?.throwIfAborted()),
    replace: (next: T | null, transitionSignal?: AbortSignal) => generation.replace(next, () => transitionSignal?.throwIfAborted()),
  }))), signal);
  check();
  return result;
}
