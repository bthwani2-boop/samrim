import { captureOperationAttempt, type OperationAttempt, type PendingOperationAttempt, parseOperationAttempt, sameOperationGeneration } from "@bthwani/dsh";
import { captureJsonRecord } from "@bthwani/http-json";
import { isIdentityActorId } from "@bthwani/identity";
import { type MerchantCommandRecoveryPort, MerchantJournalError, withMerchantCommandJournal } from "../mutation-recovery/command-journal";

export type StoreRegistrationRecovery = Readonly<{ key: string; record: OperationAttempt | null }>;
type Claim = { status: "claimed"; pending: PendingOperationAttempt } | { status: "changed" } | { status: "mismatch" };

const prefix = "REGISTRATION_RECOVERY";
const namespace = "bthwani.merchant.store-registration.pending.v1.";
function captureOpened(value: unknown): StoreRegistrationRecovery {
  const fields = captureJsonRecord(value, ["key", "record"]);
  if (!fields || typeof fields.key !== "string" || !fields.key.startsWith(namespace) ||
      fields.key.length !== namespace.length + 64 || /[^a-f0-9]/.test(fields.key.slice(namespace.length))) throw new Error(prefix + "_INVALID");
  return Object.freeze({ key: fields.key, record: captureOperationAttempt(fields.record) });
}
function generationChanged(error: unknown) {
  return error instanceof MerchantJournalError && error.reason === "CHANGED";
}

async function fingerprint(port: MerchantCommandRecoveryPort, input: string) {
  const value = await port.digest(input);
  if (typeof value !== "string" || value.length !== 64 || !/^[a-f0-9]{64}$/.test(value)) throw new Error(prefix + "_INVALID");
  return value;
}

export async function openStoreRegistrationRecovery(port: MerchantCommandRecoveryPort, actorId: string): Promise<StoreRegistrationRecovery> {
  if (!isIdentityActorId(actorId)) throw new Error(prefix + "_INVALID");
  const key = namespace + await fingerprint(port, actorId);
  return withMerchantCommandJournal(port, key, parseOperationAttempt, async journal =>
    Object.freeze({ key, record: journal.attempt }), { prefix });
}

/** Claim and receipt lookup are cancellable observations of the exact
 * original attempt. They may not publish even a negative observation after
 * caller retirement. A committed local claim remains available for recovery. */
export async function claimStoreRegistration(port: MerchantCommandRecoveryPort, opened: StoreRegistrationRecovery,
  signature: string, signal: AbortSignal): Promise<Claim> {
  signal.throwIfAborted();
  const original = captureOpened(opened);
  if (typeof signature !== "string") throw new Error(prefix + "_INVALID");
  const hash = await fingerprint(port, signature);
  signal.throwIfAborted();
  try {
    return await withMerchantCommandJournal<OperationAttempt, Claim>(port, original.key, parseOperationAttempt, async journal => {
      const current = journal.attempt;
      if (!sameOperationGeneration(current, original.record)) return { status: "changed" };
      const previous = current && !current.settled ? current : null;
      if (previous && previous.fingerprint !== hash) return { status: "mismatch" };
      const pending = previous ?? captureOperationAttempt({ fingerprint: hash, operationId: port.randomUUID() });
      if (!pending) throw new Error(prefix + "_INVALID");
      if (previous) await journal.confirm();
      else await journal.replace(pending);
      return Object.freeze({ status: "claimed", pending });
    }, { prefix, signal });
  } catch (error) {
    signal.throwIfAborted();
    if (generationChanged(error)) return { status: "changed" };
    throw error;
  }
}

export async function currentStoreRegistration(port: MerchantCommandRecoveryPort, opened: StoreRegistrationRecovery,
  signal: AbortSignal): Promise<boolean> {
  signal.throwIfAborted();
  const original = captureOpened(opened);
  try {
    return await withMerchantCommandJournal(port, original.key, parseOperationAttempt, async journal => {
      if (!sameOperationGeneration(journal.attempt, original.record)) return false;
      await journal.confirm();
      return true;
    }, { prefix, signal });
  } catch (error) {
    signal.throwIfAborted();
    if (generationChanged(error)) return false;
    throw error;
  }
}

/** The caller has independently admitted a terminal owner outcome.
 * Its durable settlement is not cancelled by the initiating screen. */
export async function settleStoreRegistration(port: MerchantCommandRecoveryPort, key: string, pending: PendingOperationAttempt): Promise<OperationAttempt> {
  const original = captureOpened({ key, record: pending });
  if (!original.record || original.record.settled) throw new Error(prefix + "_INVALID");
  const attempt = original.record;
  const settled = Object.freeze({ ...attempt, settled: true as const });
  try {
    return await withMerchantCommandJournal(port, original.key, parseOperationAttempt, async journal => {
      const current = journal.attempt;
      const alreadySettled = sameOperationGeneration(current, settled);
      if (!alreadySettled && !sameOperationGeneration(current, attempt)) throw new Error("REGISTRATION_GENERATION_CHANGED");
      if (alreadySettled) await journal.confirm();
      else await journal.replace(settled);
      return settled;
    }, { prefix });
  } catch (error) {
    if (generationChanged(error)) throw new Error("REGISTRATION_GENERATION_CHANGED");
    throw error;
  }
}
