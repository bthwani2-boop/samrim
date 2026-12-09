import { withLockedRecoveryGeneration } from "@bthwani/recovery-lock";
import { runCustomerOwnerOperation } from "../access/owner-operation-lifetime.ts";

export type MutationRecoveryPort = Readonly<{
  read: (key: string) => Promise<string | null>;
  write: (key: string, value: string) => Promise<void>;
  remove: (key: string) => Promise<void>;
  lock: <T>(key: string, action: () => Promise<T>, signal: AbortSignal) => Promise<T>;
  digest: (value: string) => Promise<string>;
  randomUUID: () => string;
}>;

export async function recoveryHash(port: MutationRecoveryPort, value: string) {
  const digest = await port.digest(value);
  if (typeof digest !== "string" || digest.length !== 64 || /[^a-f0-9]/.test(digest)) throw new Error("MUTATION_RECOVERY_INVALID");
  return digest;
}

type RecoveryJournal = Readonly<{
  original: string | null;
  replace: (next: string | null) => Promise<void>;
}>;

/** Customer supplies its original storage and owner-operation lifetime.
 * The shared locked generation owns capture, transition and durable readback. */
export async function withRecoveryJournal<T>(
  port: MutationRecoveryPort, key: string, signal: AbortSignal, check: () => void,
  action: (journal: RecoveryJournal) => Promise<T>,
  invalid: () => Error = () => new Error("MUTATION_RECOVERY_STORAGE_UNVERIFIED"),
): Promise<T> {
  check();
  return port.lock(key, () => withLockedRecoveryGeneration<string, T>({
    read: () => port.read(key),
    write: next => next === null ? port.remove(key) : port.write(key, next),
    capture: raw => raw,
    encode: next => next,
    check,
    changed: invalid,
    unconfirmed: invalid,
  }, generation => action(Object.freeze({ original: generation.attempt, replace: generation.replace }))), signal);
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
      if ("expiresAt" in result) evidenceExpiry = constrainExpiry(result.expiresAt ?? Number.NaN);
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
