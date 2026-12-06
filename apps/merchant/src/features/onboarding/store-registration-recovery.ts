import { type PendingRegistration, parseRegistrationAttempt, type RegistrationAttempt, sameRegistrationGeneration } from "@bthwani/dsh";
import { isIdentityActorId } from "@bthwani/identity";
import { type MerchantCommandRecoveryPort, MerchantJournalError, withMerchantCommandJournal } from "../mutation-recovery/command-journal";

export type StoreRegistrationRecovery = Readonly<{ key: string; record: RegistrationAttempt | null }>;
type Claim = { status: "claimed"; pending: PendingRegistration } | { status: "changed" } | { status: "mismatch" };

const prefix = "REGISTRATION_RECOVERY";
function generationChanged(error: unknown) {
  return error instanceof MerchantJournalError && error.reason === "CHANGED";
}

async function fingerprint(port: MerchantCommandRecoveryPort, input: string) {
  const value = await port.digest(input);
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) throw Error("REGISTRATION_RECOVERY_INVALID");
  return value;
}

export async function openStoreRegistrationRecovery(port: MerchantCommandRecoveryPort, actorId: string): Promise<StoreRegistrationRecovery> {
  if (!isIdentityActorId(actorId)) throw Error("REGISTRATION_RECOVERY_INVALID");
  const key = "bthwani.merchant.store-registration.pending.v1." + await fingerprint(port, actorId);
  return withMerchantCommandJournal(port, key, parseRegistrationAttempt, async journal =>
    Object.freeze({ key, record: journal.attempt }), prefix);
}

export async function claimStoreRegistration(port: MerchantCommandRecoveryPort, opened: StoreRegistrationRecovery,
  signature: string, signal: AbortSignal): Promise<Claim> {
  signal.throwIfAborted();
  const hash = await fingerprint(port, signature);
  try {
    return await withMerchantCommandJournal<RegistrationAttempt, Claim>(port, opened.key, parseRegistrationAttempt, async journal => {
      signal.throwIfAborted();
      const current = journal.attempt;
      if (!sameRegistrationGeneration(current, opened.record)) return { status: "changed" };
      const previous = current && !current.settled ? current : null;
      if (previous && previous.fingerprint !== hash) return { status: "mismatch" };
      const pending = previous ?? { fingerprint: hash, operationId: port.randomUUID() };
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
  try {
    return await withMerchantCommandJournal(port, opened.key, parseRegistrationAttempt, async journal => {
      signal.throwIfAborted();
      if (!sameRegistrationGeneration(journal.attempt, opened.record)) return false;
      await journal.confirm(signal);
      return true;
    }, prefix);
  } catch (error) {
    if (generationChanged(error)) return false;
    throw error;
  }
}

export async function settleStoreRegistration(port: MerchantCommandRecoveryPort, key: string, pending: PendingRegistration): Promise<RegistrationAttempt> {
  try {
    return await withMerchantCommandJournal(port, key, parseRegistrationAttempt, async journal => {
      const current = journal.attempt;
      const settled = { ...pending, settled: true as const };
      const alreadySettled = sameRegistrationGeneration(current, settled);
      if (!alreadySettled && !sameRegistrationGeneration(current, pending)) throw Error("REGISTRATION_GENERATION_CHANGED");
      if (alreadySettled) await journal.confirm();
      else await journal.replace(settled);
      return settled;
    }, prefix);
  } catch (error) {
    if (generationChanged(error)) throw Error("REGISTRATION_GENERATION_CHANGED");
    throw error;
  }
}
