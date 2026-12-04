export type MutationRecoveryPort = {
  read: (key: string) => Promise<string | null>;
  write: (key: string, value: string) => Promise<void>;
  remove: (key: string) => Promise<void>;
  lock: <T>(key: string, signal: AbortSignal, action: () => Promise<T>) => Promise<T>;
  digest: (value: string) => Promise<string>;
  randomUUID: () => string;
};

export async function recoveryHash(port: MutationRecoveryPort, value: string) {
  const digest = await port.digest(value);
  if (digest.length !== 64 || /[^a-f0-9]/.test(digest)) throw new Error("MUTATION_RECOVERY_INVALID");
  return digest;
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