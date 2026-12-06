import { captureRegistrationAttempt, type PendingRegistration, parseRegistrationAttempt, type RegistrationAttempt, sameRegistrationGeneration } from "@bthwani/dsh";
import { captureJsonRecord } from "@bthwani/http-json";
import { isIdentityActorId } from "@bthwani/identity";
import { type MerchantCommandRecoveryPort, MerchantJournalError, withMerchantCommandJournal } from "../mutation-recovery/command-journal";

export type StoreRegistrationRecovery = Readonly<{ key: string; record: RegistrationAttempt | null }>;
type Claim = { status: "claimed"; pending: PendingRegistration } | { status: "changed" } | { status: "mismatch" };

const prefix = "REGISTRATION_RECOVERY";
const namespace = "bthwani.merchant.store-registration.pending.v1.";
function captureOpened(value: unknown): StoreRegistrationRecovery {
  const fields = captureJsonRecord(value, ["key", "record"]);
  if (!fields || typeof fields.key !== "string" || !fields.key.startsWith(namespace) ||
      fields.key.length !== namespace.length + 64 || /[^a-f0-9]/.test(fields.key.slice(namespace.length))) throw Error(prefix + "_INVALID");
  return Object.freeze({ key: fields.key, record: captureRegistrationAttempt(fields.record) });
}
function generationChanged(error: unknown) {
  return error instanceof MerchantJournalError && error.reason === "CHANGED";
}

async function fingerprint(port: MerchantCommandRecoveryPort, input: string) {
  const value = await port.digest(input);
  if (typeof value !== "string" || value.length !== 64 || !/^[a-f0-9]{64}$/.test(value)) throw Error("REGISTRATION_RECOVERY_INVALID");
  return value;
}

export async function openStoreRegistrationRecovery(port: MerchantCommandRecoveryPort, actorId: string): Promise<StoreRegistrationRecovery> {
  if (!isIdentityActorId(actorId)) throw Error("REGISTRATION_RECOVERY_INVALID");
  const key = namespace + await fingerprint(port, actorId);
  return withMerchantCommandJournal(port, key, parseRegistrationAttempt, async journal =>
    Object.freeze({ key, record: journal.attempt }), prefix);
}

export async function claimStoreRegistration(port: MerchantCommandRecoveryPort, opened: StoreRegistrationRecovery,
  signature: string, signal: AbortSignal): Promise<Claim> {
  signal.throwIfAborted();
  const original = captureOpened(opened);
  if (typeof signature !== "string") throw Error(prefix + "_INVALID");
  const hash = await fingerprint(port, signature);
  signal.throwIfAborted();
  try {
    return await withMerchantCommandJournal<RegistrationAttempt, Claim>(port, original.key, parseRegistrationAttempt, async journal => {
      signal.throwIfAborted();
      const current = journal.attempt;
      if (!sameRegistrationGeneration(current, original.record)) return { status: "changed" };
      const previous = current && !current.settled ? current : null;
      if (previous && previous.fingerprint !== hash) return { status: "mismatch" };
      const pending = previous ?? captureRegistrationAttempt({ fingerprint: hash, operationId: port.randomUUID() });
      if (!pending) throw Error(prefix + "_INVALID");
      if (previous) await journal.confirm(signal);
      else await journal.replace(pending, signal);
      return { status: "claimed", pending };
    }, prefix);
  } catch (error) {
    if (generationChanged(error)) return { status: "changed" };
    throw error;
  }
}

export async function currentStoreRegistration(port: MerchantCommandRecoveryPort, opened: StoreRegistrationRecovery,
  signal: AbortSignal): Promise<boolean> {
  signal.throwIfAborted();
  const original = captureOpened(opened);
  try {
    return await withMerchantCommandJournal(port, original.key, parseRegistrationAttempt, async journal => {
      signal.throwIfAborted();
      if (!sameRegistrationGeneration(journal.attempt, original.record)) return false;
      await journal.confirm(signal);
      return true;
    }, prefix);
  } catch (error) {
    if (generationChanged(error)) return false;
    throw error;
  }
}

export async function settleStoreRegistration(port: MerchantCommandRecoveryPort, key: string, pending: PendingRegistration): Promise<RegistrationAttempt> {
  const original = captureOpened({ key, record: pending });
  if (!original.record || original.record.settled) throw Error(prefix + "_INVALID");
  const attempt = original.record;
  const settled = Object.freeze({ ...attempt, settled: true as const });
  try {
    return await withMerchantCommandJournal(port, original.key, parseRegistrationAttempt, async journal => {
      const current = journal.attempt;
      const alreadySettled = sameRegistrationGeneration(current, settled);
      if (!alreadySettled && !sameRegistrationGeneration(current, attempt)) throw Error("REGISTRATION_GENERATION_CHANGED");
      if (alreadySettled) await journal.confirm();
      else await journal.replace(settled);
      return settled;
    }, prefix);
  } catch (error) {
    if (generationChanged(error)) throw Error("REGISTRATION_GENERATION_CHANGED");
    throw error;
  }
}
