export type MutationRecoveryPort = Readonly<{
  read: (key: string) => Promise<string | null>;
  write: (key: string, value: string) => Promise<void>;
  remove: (key: string) => Promise<void>;
  lock: <T>(key: string, signal: AbortSignal, action: () => Promise<T>) => Promise<T>;
  digest: (value: string) => Promise<string>;
  randomUUID: () => string;
}>;

// SecureStore does not provide transactional exclusion. Keep the Customer
// journal's native slot until the durable transition actually returns.
const nativeJournalTails = new Map<string, Promise<void>>();
export async function withNativeCustomerJournal<T>(platform: string, key: string, signal: AbortSignal, action: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  if (platform !== "android" && platform !== "ios") throw Error("MUTATION_RECOVERY_LOCK_UNAVAILABLE");
  const result = (nativeJournalTails.get(key) ?? Promise.resolve()).then(() => {
    signal.throwIfAborted();
    return action();
  });
  const tail = result.then(() => undefined, () => undefined);
  nativeJournalTails.set(key, tail);
  void tail.then(() => { if (nativeJournalTails.get(key) === tail) nativeJournalTails.delete(key); });
  return result;
}

export async function recoveryHash(port: MutationRecoveryPort, value: string) {
  const digest = await port.digest(value);
  if (digest.length !== 64 || /[^a-f0-9]/.test(digest)) throw new Error("MUTATION_RECOVERY_INVALID");
  return digest;
}

type RecoveryJournal = Readonly<{
  original: string | null;
  replace: (next: string | null) => Promise<void>;
}>;

/** One storage protocol for all recovery namespaces. Only the native lock
 * owns exclusion; a local record never proves a business outcome. A failed
 * transition poisons this visit, even if the storage effect is unknown.
 */
export async function withRecoveryJournal<T>(
  port: MutationRecoveryPort, key: string, signal: AbortSignal, check: () => void,
  action: (journal: RecoveryJournal) => Promise<T>,
  invalid: () => Error = () => new Error("MUTATION_RECOVERY_STORAGE_UNVERIFIED"),
): Promise<T> {
  check();
  return port.lock(key, signal, async () => {
    check();
    let current = await port.read(key);
    check();
    let active = true;
    let transitioning = false;
    const journal: RecoveryJournal = Object.freeze({
      original: current,
      async replace(next: string | null) {
        check();
        if (!active || transitioning) throw invalid();
        transitioning = true;
        try {
          if (await port.read(key) !== current) throw invalid();
          check();
          if (next === null) await port.remove(key);
          else await port.write(key, next);
          check();
          if (await port.read(key) !== next) throw invalid();
          check();
          current = next;
        } catch (error) {
          active = false;
          throw error;
        } finally { transitioning = false; }
      },
    });
    try {
      const result = await action(journal);
      check();
      return result;
    } finally { active = false; }
  });
}

type Interrupted = { kind: "unknown" | "unavailable" };
type Lifetime = { signal: AbortSignal; check: () => void; admit: (result: { kind: string; expiresAt?: number }) => void; dispatch: () => void };
// One bounded recovery may include multiple owner exchanges. A single outer budget
// also bounds local hashing, storage and lock acquisition. Retire the caller,
// never release a lock early while a possibly durable storage write is pending.
const budgetMs = 30_000;

export async function runMutationRecovery<T extends { kind: string; expiresAt?: number }>(
  caller: AbortSignal, recover: (lifetime: Lifetime) => Promise<T>,
): Promise<T | Interrupted> {
  if (caller.aborted) return { kind: "unavailable" };
  const cutoff = performance.now() + budgetMs;
  const deadline = new AbortController();
  const signal = AbortSignal.any([caller, deadline.signal]);
  let dispatched = false;
  const interrupted = (): Interrupted => ({ kind: dispatched ? "unknown" : "unavailable" });
  const check = () => {
    if (performance.now() >= cutoff) deadline.abort();
    signal.throwIfAborted();
  };
  const admit = (result: { kind: string; expiresAt?: number }) => {
    check();
    if ("expiresAt" in result && (typeof result.expiresAt !== "number" ||
      !Number.isFinite(result.expiresAt) || result.expiresAt <= Date.now())) throw new Error("MUTATION_RECOVERY_STALE");
  };
  const dispatch = () => { check(); dispatched = true; };
  let stop!: () => void;
  const stopped = new Promise<Interrupted>(resolve => {
    stop = () => resolve(interrupted());
    signal.addEventListener("abort", stop, { once: true });
  });
  const timer = setTimeout(() => deadline.abort(), budgetMs);
  try {
    check();
    const work = recover({ signal, check, admit, dispatch }).then(result => {
      admit(result);
      return result;
    });
    return await Promise.race([work, stopped]);
  } catch {
    return interrupted();
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
}