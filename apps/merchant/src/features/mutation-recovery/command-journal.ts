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

/** The one Merchant storage-generation protocol. Native exclusion owns the
 * slot until the actual work ends. Each domain supplies its record parser and
 * decides what owner outcome permits a transition; storage proves no effect.
 * A failed, overlapping or retired visit cannot write again. */
export async function withMerchantCommandJournal<T, R>(
  port: MerchantCommandJournalPort, key: string, parse: (raw: string | null) => T | null,
  action: (journal: MerchantCommandJournal<T>) => Promise<R>, prefix = "RECOVERY",
): Promise<R> {
  const changed = () => new MerchantJournalError("CHANGED", prefix);
  return port.lock(key, async () => {
    let raw = await port.read(key);
    let attempt = parse(raw);
    let active = true;
    let poisoned = false;
    let pending: Promise<void> | null = null;
    const check = (signal?: AbortSignal) => {
      if (!active || poisoned) throw changed();
      signal?.throwIfAborted();
    };
    const confirm = async (signal?: AbortSignal) => {
      check(signal);
      const observed = await port.read(key);
      check(signal);
      if (observed !== raw) throw changed();
    };
    function transition(signal: AbortSignal | undefined, operation: () => Promise<void>): Promise<void> {
      if (!active || poisoned || pending !== null) {
        poisoned = true;
        return Promise.reject(changed());
      }
      const work = (async () => {
        try { check(signal); await operation(); }
        catch (error) { poisoned = true; throw error; }
      })();
      const tracked = work.finally(() => { pending = null; });
      pending = tracked;
      // The enclosing lock also observes unawaited work before release.
      void tracked.catch(() => undefined);
      return tracked;
    }
    const journal: MerchantCommandJournal<T> = Object.freeze({
      get attempt() { check(); return attempt; },
      confirm: signal => transition(signal, () => confirm(signal)),
      replace(next, signal) {
        return transition(signal, async () => {
          const successor = next === null ? null : JSON.stringify(next);
          const admitted = parse(successor);
          await confirm(signal);
          check(signal);
          await port.write(key, successor);
          const observed = await port.read(key);
          check(signal);
          if (observed !== successor) throw new MerchantJournalError("UNCONFIRMED", prefix);
          raw = successor;
          attempt = admitted;
        });
      },
    });
    try {
      const result = await action(journal);
      if (pending !== null) throw changed();
      return result;
    } finally {
      active = false;
      // A callback that accidentally returns early cannot release the actual
      // lock ahead of a possibly durable write. Do not retry unknown effects.
      if (pending !== null) await (pending as Promise<void>).catch(() => undefined);
    }
  });
}
