import { runCustomerOwnerOperation } from "../access/owner-operation-lifetime.ts";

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

/** The single Customer journal generation protocol. A lock owns the actual
 * storage transition, not merely the caller's lifetime. A rejected, overlapping
 * or retired transition cannot authorize another write in the same visit.
 * The application journal is recovery evidence, never a business writer.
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
    let poisoned = false;
    let pending: Promise<void> | null = null;

    function admit() {
      if (!active || poisoned) throw invalid();
      check();
    }

    const journal: RecoveryJournal = Object.freeze({
      original: current,
      replace(next: string | null): Promise<void> {
        if (!active || poisoned || pending !== null) {
          poisoned = true;
          return Promise.reject(invalid());
        }
        const work = (async () => {
          try {
            admit();
            if (await port.read(key) !== current) throw invalid();
            admit();
            if (next === null) await port.remove(key);
            else await port.write(key, next);
            admit();
            if (await port.read(key) !== next) throw invalid();
            admit();
            current = next;
          } catch (error) {
            poisoned = true;
            throw error;
          }
        })();
        const tracked = work.finally(() => { pending = null; });
        pending = tracked;
        void tracked.catch(() => undefined);
        return tracked;
      },
    });
    try {
      const result = await action(journal);
      if (pending !== null) throw invalid();
      check();
      return result;
    } finally {
      active = false;
      // Retiring a visit must not release exclusion ahead of an actual
      // storage effect, even when its caller neglected to await it.
      if (pending !== null) await (pending as Promise<void>).catch(() => undefined);
    }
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
  let dispatched = false;
  return runCustomerOwnerOperation<T | Interrupted>(caller, budgetMs, async (signal, check, _now, constrainExpiry) => {
    let evidenceExpiry = Infinity;
    const admit = (result: { kind: string; expiresAt?: number }) => {
      check();
      if ("expiresAt" in result) evidenceExpiry = constrainExpiry(result.expiresAt ?? NaN);
    };
    const dispatch = () => { check(); dispatched = true; };
    const result = await recover({ signal, check, admit, dispatch });
    admit(result);
    // Projection cannot extend the earliest owner evidence admitted in this operation.
    return "expiresAt" in result && result.expiresAt !== evidenceExpiry
      ? { ...result, expiresAt: evidenceExpiry }
      : result;
  }, () => ({ kind: dispatched ? "unknown" : "unavailable" }));
}
