import { DshPublicError, isDateTime, isPublicId, type MerchantStoreProfileChange, parseRegistrationAttempt, prepareMerchantStoreProfileChange, prepareStoreOperationalChange, type RegistrationAttempt, type StoreOperationalChange, sameRegistrationGeneration } from "@bthwani/dsh";
import { isIdentityActorId } from "@bthwani/identity";

import { type MerchantCommandJournal, type MerchantCommandRecoveryPort, withMerchantCommandJournal } from "../mutation-recovery/command-journal";

type Kind = "profile" | "availability";
type ProfileRecord = Readonly<{ expectedVersion: number; attempt: RegistrationAttempt }>;
type AvailabilityRecord = ProfileRecord & Readonly<{ pausedUntil: string | null }>;
type Records = { profile: ProfileRecord; availability: AvailabilityRecord };
type Opened<K extends Kind> = Readonly<{ key: string; record: Records[K] | null }>;
export type ProfileRecovery = Opened<"profile">;
export type AvailabilityRecovery = Opened<"availability">;
type ProfileDraft = Omit<MerchantStoreProfileChange, "operationId">;
type AvailabilityDraft = Omit<StoreOperationalChange, "operationId"> & { pausedUntil: string | null };

function failure(kind: Kind, reason: "INVALID" | "CHANGED" | "MISMATCH"): never {
  throw Error(kind.toUpperCase() + "_RECOVERY_" + reason);
}

// The existing durable key and exact wire format are compatibility boundaries.
// Parse both historical records at one boundary; retain the absolute pause
// instant and delegate the generation metadata to its DSH owner.
function parse<K extends Kind>(kind: K, raw: string | null): Records[K] | null {
  if (raw === null) return null;
  try {
    if (typeof raw !== "string" || raw.length > (kind === "profile" ? 256 : 512)) throw Error();
    const value = JSON.parse(raw);
    const fields = kind === "profile" ? ["expectedVersion", "attempt"] : ["expectedVersion", "pausedUntil", "attempt"];
    if (!value || typeof value !== "object" || Array.isArray(value) ||
      JSON.stringify(value) !== raw || Object.keys(value).length !== fields.length ||
      !fields.every(field => Object.hasOwn(value, field))) throw Error();
    const { expectedVersion, pausedUntil } = value;
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1 ||
      expectedVersion >= Number.MAX_SAFE_INTEGER ||
      (kind === "availability" && pausedUntil !== null && !isDateTime(pausedUntil))) throw Error();
    const attempt = parseRegistrationAttempt(JSON.stringify(value.attempt));
    if (!attempt) throw Error();
    return Object.freeze(kind === "profile"
      ? { expectedVersion, attempt: Object.freeze(attempt) }
      : { expectedVersion, pausedUntil, attempt: Object.freeze(attempt) }) as Records[K];
  } catch { return failure(kind, "INVALID"); }
}

function same<K extends Kind>(kind: K, a: Records[K] | null, b: Records[K] | null): boolean {
  if (!a || !b) return a === b;
  return a.expectedVersion === b.expectedVersion && sameRegistrationGeneration(a.attempt, b.attempt) &&
    (kind === "profile" || (a as AvailabilityRecord).pausedUntil === (b as AvailabilityRecord).pausedUntil);
}

async function digest(port: MerchantCommandRecoveryPort, kind: Kind, input: string): Promise<string> {
  const hash = await port.digest(input);
  if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) return failure(kind, "INVALID");
  return hash;
}

async function open<K extends Kind>(port: MerchantCommandRecoveryPort, kind: K, actorId: string, storeId: string): Promise<Opened<K>> {
  if (!isIdentityActorId(actorId) || !isPublicId(storeId)) return failure(kind, "INVALID");
  const key = "bthwani.merchant.store-" + kind + "-attempt.v1." + await digest(port, kind, JSON.stringify([actorId, storeId]));
  return withMerchantCommandJournal(port, key, raw => parse(kind, raw), async journal => Object.freeze({ key, record: journal.attempt }), kind.toUpperCase() + "_RECOVERY");
}


type Prepared<K extends Kind, Command> = Readonly<{
  command: Command;
  fingerprintInput: string;
  record: (attempt: RegistrationAttempt) => Records[K];
}>;

// Profile and availability retain their own command semantics; both consume
// the same locked storage generation. No feature owns a second writer.
async function claim<K extends Kind, Command extends { operationId: string }>(
  port: MerchantCommandRecoveryPort, kind: K, opened: Opened<K>, journal: MerchantCommandJournal<Records[K]>, signal: AbortSignal,
  prepare: (pending: Records[K] | null, operationId: string) => Prepared<K, Command>,
) {
  signal.throwIfAborted();
  const current = journal.attempt;
  if (!same(kind, current, opened.record)) return failure(kind, "CHANGED");
  const pending = current && !current.attempt.settled ? current : null;
  const prepared = prepare(pending, pending?.attempt.operationId ?? port.randomUUID());
  const fingerprint = await digest(port, kind, prepared.fingerprintInput);
  signal.throwIfAborted();
  if (pending && pending.attempt.fingerprint !== fingerprint) return failure(kind, "MISMATCH");
  if (pending) {
    await journal.confirm(signal);
  } else {
    await journal.replace(prepared.record({ operationId: prepared.command.operationId, fingerprint }), signal);
  }
  signal.throwIfAborted();
  const record = journal.attempt;
  if (!record) return failure(kind, "INVALID");
  return { command: prepared.command, recovery: Object.freeze({ key: opened.key, record }), retry: pending !== null };
}

// Only a terminal owner outcome settles the exact original claimed record.
async function settle<K extends Kind>(kind: K, claimed: Opened<K>, journal: MerchantCommandJournal<Records[K]>) {
  const current = journal.attempt;
  if (!current || !claimed.record) return failure(kind, "CHANGED");
  const settled: Records[K] = { ...claimed.record, attempt: { ...claimed.record.attempt, settled: true } };
  if (same(kind, current, settled)) { await journal.confirm(); return; }
  if (!same(kind, current, claimed.record)) return failure(kind, "CHANGED");
  await journal.replace(settled);
}

export function openProfileRecovery(port: MerchantCommandRecoveryPort, scope: { actorId: string; storeId: string }): Promise<ProfileRecovery> {
  return open(port, "profile", scope.actorId, scope.storeId);
}

export function openAvailabilityRecovery(port: MerchantCommandRecoveryPort, actorId: string, storeId: string): Promise<AvailabilityRecovery> {
  return open(port, "availability", actorId, storeId);
}

// Publication is a current policy denial, not a terminal stale-version receipt.
export function profileRejection(error: unknown): "version" | "published" | null {
  if (!(error instanceof DshPublicError)) return null;
  if (error.status === 409 && error.code === "STORE_PROFILE_VERSION_CONFLICT") return "version";
  if (error.status === 403 && error.code === "STORE_PROFILE_PUBLISHED") return "published";
  return null;
}

export async function claimProfileChange(port: MerchantCommandRecoveryPort, opened: ProfileRecovery, draft: ProfileDraft, signal: AbortSignal) {
  signal.throwIfAborted();
  return withMerchantCommandJournal(port, opened.key, raw => parse("profile", raw), async journal => {
    const { command, recovery } = await claim(port, "profile", opened, journal, signal, (pending, operationId) => {
      const command = prepareMerchantStoreProfileChange({
        name: draft.name, description: draft.description, expectedVersion: pending?.expectedVersion ?? draft.expectedVersion, operationId,
      });
      return {
        command, fingerprintInput: JSON.stringify([command.expectedVersion, command.name, command.description]),
        record: attempt => ({ expectedVersion: command.expectedVersion, attempt }),
      };
    });
    return { command, recovery };
  }, "PROFILE_RECOVERY");
}

export async function settleProfileChange(port: MerchantCommandRecoveryPort, claimed: ProfileRecovery): Promise<void> {
  await withMerchantCommandJournal(port, claimed.key, raw => parse("profile", raw), journal => settle("profile", claimed, journal), "PROFILE_RECOVERY");
}

export async function executeAvailabilityChange(port: MerchantCommandRecoveryPort, opened: AvailabilityRecovery, draft: AvailabilityDraft,
  signal: AbortSignal, save: (command: StoreOperationalChange) => Promise<void>): Promise<"saved" | "version" | "invalid"> {
  signal.throwIfAborted();
  return withMerchantCommandJournal(port, opened.key, raw => parse("availability", raw), async journal => {
    const { command, recovery, retry } = await claim(port, "availability", opened, journal, signal, (pending, operationId) => {
      // A weekly schedule is a set of disjoint windows; preserve the first
      // dispatch ordering and exact original pause instant across retries.
      const weekly = [...draft.weekly].sort((a, b) => a.weekday - b.weekday || a.opens - b.opens || a.closes - b.closes);
      const command = prepareStoreOperationalChange({
        ...draft, weekly, expectedVersion: pending?.expectedVersion ?? draft.expectedVersion,
        pausedUntil: pending ? pending.pausedUntil : draft.pausedUntil, operationId,
      });
      return {
        command, fingerprintInput: JSON.stringify([command.expectedVersion, command.weekly, command.preparationMinutes, command.pausedUntil, command.reason]),
        record: attempt => ({ expectedVersion: command.expectedVersion, pausedUntil: command.pausedUntil ?? null, attempt }),
      };
    });
    signal.throwIfAborted();
    let outcome: "saved" | "version" | "invalid" = "saved";
    try { await save(command); }
    catch (error) {
      if (error instanceof DshPublicError && error.status === 409 && error.code === "STORE_AVAILABILITY_VERSION_CONFLICT") outcome = "version";
      else if (!retry && error instanceof DshPublicError && error.status === 400 && error.code === "INVALID_OPERATIONAL_CHANGE") outcome = "invalid";
      else throw error;
    }
    await settle("availability", recovery, journal);
    return outcome;
  }, "AVAILABILITY_RECOVERY");
}
