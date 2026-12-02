import { DshPublicError, isDateTime, isPublicId, parseRegistrationAttempt, prepareStoreOperationalChange, type RegistrationAttempt, type StoreOperationalChange } from "@bthwani/dsh";
import { isIdentityActorId } from "@bthwani/identity";

export type RecoveryPort = {
  read(key: string): Promise<string | null>;
  write(key: string, value: string): Promise<void>;
  lock<T>(key: string, action: () => Promise<T>): Promise<T>;
  digest(value: string): Promise<string>;
  randomUUID(): string;
};
type Attempt = Readonly<{ expectedVersion: number; pausedUntil: string | null; attempt: RegistrationAttempt }>;
export type AvailabilityRecovery = Readonly<{ key: string; record: Attempt | null }>;
type Draft = Omit<StoreOperationalChange, "operationId"> & { pausedUntil: string | null };

function parse(raw: string | null): Attempt | null {
  if (raw === null) return null;
  try {
    if (raw.length > 512) throw Error();
    const value = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value) ||
      JSON.stringify(value) !== raw || Object.keys(value).length !== 3 ||
      !Object.hasOwn(value, "expectedVersion") || !Object.hasOwn(value, "pausedUntil") || !Object.hasOwn(value, "attempt")) throw Error();
    const { expectedVersion, pausedUntil } = value;
    // Recover the original owner command, not a JavaScript-normalized instant.
    // Use the same DSH admission as the first submission and retain its text.
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1 ||
      expectedVersion >= Number.MAX_SAFE_INTEGER ||
      (pausedUntil !== null && !isDateTime(pausedUntil))) throw Error();
    const attempt = parseRegistrationAttempt(JSON.stringify(value.attempt));
    if (!attempt) throw Error();
    return Object.freeze({ expectedVersion, pausedUntil, attempt: Object.freeze(attempt) });
  } catch { throw Error("AVAILABILITY_RECOVERY_INVALID"); }
}
async function digest(port: RecoveryPort, value: string) {
  const hash = await port.digest(value);
  if (!/^[a-f0-9]{64}$/.test(hash)) throw Error("AVAILABILITY_RECOVERY_INVALID");
  return hash;
}
export async function openAvailabilityRecovery(port: RecoveryPort, actorId: string, storeId: string): Promise<AvailabilityRecovery> {
  if (!isIdentityActorId(actorId) || !isPublicId(storeId)) throw Error("AVAILABILITY_RECOVERY_INVALID");
  const key = "bthwani.merchant.store-availability-attempt.v1." + await digest(port, JSON.stringify([actorId, storeId]));
  return port.lock(key, async () => Object.freeze({ key, record: parse(await port.read(key)) }));
}
export async function executeAvailabilityChange(
  port: RecoveryPort, opened: AvailabilityRecovery, draft: Draft, signal: AbortSignal,
  save: (command: StoreOperationalChange) => Promise<void>,
): Promise<"saved" | "version" | "invalid"> {
  signal.throwIfAborted();
  return port.lock(opened.key, async () => {
    signal.throwIfAborted();
    const current = parse(await port.read(opened.key));
    if (JSON.stringify(current) !== JSON.stringify(opened.record)) throw Error("AVAILABILITY_RECOVERY_CHANGED");
    const pending = current && !current.attempt.settled ? current : null;
    // A weekly schedule is a set of disjoint windows. Canonicalize its
    // ordering before both the fingerprint and first dispatch so reopening
    // a form with the same windows does not change the original command.
    const weekly = [...draft.weekly].sort((a, b) => a.weekday - b.weekday || a.opens - b.opens || a.closes - b.closes);
    const command = prepareStoreOperationalChange({
      ...draft, weekly, expectedVersion: pending?.expectedVersion ?? draft.expectedVersion,
      pausedUntil: pending ? pending.pausedUntil : draft.pausedUntil,
      operationId: pending?.attempt.operationId ?? port.randomUUID(),
    });
    const fingerprint = await digest(port, JSON.stringify([command.expectedVersion, command.weekly,
      command.preparationMinutes, command.pausedUntil, command.reason]));
    signal.throwIfAborted();
    if (pending && pending.attempt.fingerprint !== fingerprint) throw Error("AVAILABILITY_RECOVERY_MISMATCH");
    const record = pending ?? { expectedVersion: command.expectedVersion, pausedUntil: command.pausedUntil ?? null,
      attempt: { operationId: command.operationId, fingerprint } };
    if (!pending) {
      const raw = JSON.stringify(record);
      parse(raw);
      await port.write(opened.key, raw);
    }
    signal.throwIfAborted();
    let outcome: "saved" | "version" | "invalid" = "saved";
    try { await save(command); }
    catch (error) {
      if (error instanceof DshPublicError && error.status === 409 && error.code === "STORE_AVAILABILITY_VERSION_CONFLICT") outcome = "version";
      else if (!pending && error instanceof DshPublicError && error.status === 400 && error.code === "INVALID_OPERATIONAL_CHANGE") outcome = "invalid";
      else throw error;
    }
    // Do not discard the generation on denial, policy change, or ambiguous
    // result. The original owner receipt or terminal rejection alone settles it.
    await port.write(opened.key, JSON.stringify({ ...record, attempt: { ...record.attempt, settled: true } }));
    return outcome;
  });
}
