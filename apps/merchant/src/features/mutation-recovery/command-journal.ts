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

type VisitState = { kind: "open" } | { kind: "failed"; error: unknown } | { kind: "retired" };

/** One storage-generation owner. Claim the transition and capture its exact
 * successor synchronously, before any asynchronous work or storage callback.
 * A failed transition poisons the visit. Native exclusion is retained until
 * admitted effects settle; only domain owners authorize retirement.
 */
export async function withMerchantCommandJournal<T, R>(
  port: MerchantCommandJournalPort, key: string, parse: (raw: string | null) => T | null,
  action: (journal: MerchantCommandJournal<T>) => Promise<R>, prefix = "RECOVERY",
): Promise<R> {
  const changed = () => new MerchantJournalError("CHANGED", prefix);
  return port.lock(key, async () => {
    let raw = await port.read(key);
    let attempt = parse(raw);
    let state: VisitState = { kind: "open" };
    let claimed = false;
    let pending: Promise<void> | null = null;
    function fail(error: unknown) {
      if (state.kind === "open") state = { kind: "failed", error };
    }
    function check(signal?: AbortSignal) {
      if (state.kind !== "open") throw changed();
      signal?.throwIfAborted();
    }
    function refuse(error: unknown): Promise<never> {
      fail(error);
      const rejected = Promise.reject(error);
      void rejected.catch(() => undefined);
      return rejected;
    }
    async function confirm(signal?: AbortSignal) {
      check(signal);
      const observed = await port.read(key);
      check(signal);
      if (observed !== raw) throw changed();
    }
    function transition(signal: AbortSignal | undefined, prepare: () => () => Promise<void>): Promise<void> {
      if (state.kind !== "open" || claimed) return refuse(changed());
      claimed = true;
      let operation: () => Promise<void>;
      try {
        check(signal);
        operation = prepare();
        check(signal);
      } catch (error) {
        claimed = false;
        return refuse(error);
      }
      const work = Promise.resolve().then(async () => {
        try {
          check(signal);
          await operation();
        } catch (error) {
          fail(error);
          throw error;
        }
      });
      const tracked = work.finally(() => {
        pending = null;
        claimed = false;
      });
      pending = tracked;
      void tracked.catch(() => undefined);
      return tracked;
    }
    const journal: MerchantCommandJournal<T> = Object.freeze({
      get attempt() { check(); return attempt; },
      confirm: signal => transition(signal, () => () => confirm(signal)),
      replace(next, signal) {
        return transition(signal, () => {
          const successor = next === null ? null : JSON.stringify(next);
          if (successor !== null && typeof successor !== "string") throw changed();
          const admitted = parse(successor);
          if ((successor === null) !== (admitted === null)) throw changed();
          return async () => {
            await confirm(signal);
            check(signal);
            await port.write(key, successor);
            const observed = await port.read(key);
            check(signal);
            if (observed !== successor) throw new MerchantJournalError("UNCONFIRMED", prefix);
            raw = successor;
            attempt = admitted;
          };
        });
      },
    });
    try {
      const result = await action(journal);
      // TypeScript cannot track state changes through the async closures.
      const completed = (): VisitState => state;
      const outcome = completed();
      if (claimed || pending !== null) throw changed();
      if (outcome.kind === "failed") throw outcome.error;
      if (outcome.kind !== "open") throw changed();
      return result;
    } finally {
      state = { kind: "retired" };
      if (pending !== null) await (pending as Promise<void>).catch(() => undefined);
    }
  });
}
