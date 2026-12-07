import { captureOperationAttempt, DshPublicError, isDateTime, isPublicId, type MerchantStoreProfileChange, type OperationAttempt, prepareMerchantStoreProfileChange, prepareStoreOperationalChange, type StoreOperationalChange, sameOperationGeneration } from "@bthwani/dsh";
import { captureJsonRecord } from "@bthwani/http-json";
import { isIdentityActorId } from "@bthwani/identity";

import { type MerchantCommandJournal, type MerchantCommandRecoveryPort, withMerchantCommandJournal } from "../mutation-recovery/command-journal";

type Kind = "profile" | "availability";
type ProfileRecord = Readonly<{ expectedVersion: number; attempt: OperationAttempt }>;
type AvailabilityRecord = ProfileRecord & Readonly<{ pausedUntil: string | null }>;
type Records = { profile: ProfileRecord; availability: AvailabilityRecord };
type Opened<K extends Kind> = Readonly<{ key: string; record: Records[K] | null }>;
export type ProfileRecovery = Opened<"profile">;
export type AvailabilityRecovery = Opened<"availability">;
type ProfileDraft = Omit<MerchantStoreProfileChange, "operationId">;
type AvailabilityDraft = Omit<StoreOperationalChange, "operationId"> & { pausedUntil: string | null };

function failure(kind: Kind, reason: "INVALID" | "CHANGED" | "MISMATCH"): never {
  throw new Error(kind.toUpperCase() + "_RECOVERY_" + reason);
}

// The existing durable key and exact wire format are compatibility boundaries.
// Parse both historical records at one boundary; retain the absolute pause
// instant and delegate the generation metadata to its DSH owner.
function captureRecord<K extends Kind>(kind: K, value: unknown): Records[K] | null {
  if (value === null) return null;
  const fields = captureJsonRecord(value, kind === "profile" ? ["expectedVersion", "attempt"] : ["expectedVersion", "pausedUntil", "attempt"]);
  if (!fields) return failure(kind, "INVALID");
  const { expectedVersion, pausedUntil } = fields;
  if (typeof expectedVersion !== "number" || !Number.isSafeInteger(expectedVersion) || expectedVersion < 1 ||
      expectedVersion >= Number.MAX_SAFE_INTEGER ||
      (kind === "availability" && pausedUntil !== null && !isDateTime(pausedUntil))) return failure(kind, "INVALID");
  const attempt = captureOperationAttempt(fields.attempt);
  if (!attempt) return failure(kind, "INVALID");
  return Object.freeze(kind === "profile" ? { expectedVersion, attempt } :
    { expectedVersion, pausedUntil, attempt }) as Records[K];
}

function parse<K extends Kind>(kind: K, raw: string | null): Records[K] | null {
  if (raw === null) return null;
  try {
    if (typeof raw !== "string" || raw.length > (kind === "profile" ? 256 : 512)) throw new Error();
    const value: unknown = JSON.parse(raw);
    if (value === null || JSON.stringify(value) !== raw) throw new Error();
    return captureRecord(kind, value);
  } catch { return failure(kind, "INVALID"); }
}

function captureOpened<K extends Kind>(kind: K, value: unknown): Opened<K> {
  const fields = captureJsonRecord(value, ["key", "record"]);
  const prefix = "bthwani.merchant.store-" + kind + "-attempt.v1.";
  if (!fields || typeof fields.key !== "string" || !fields.key.startsWith(prefix) ||
      fields.key.length !== prefix.length + 64 || /[^a-f0-9]/.test(fields.key.slice(prefix.length))) return failure(kind, "INVALID");
  try { return Object.freeze({ key: fields.key, record: captureRecord(kind, fields.record) }); }
  catch { return failure(kind, "INVALID"); }
}

function same<K extends Kind>(kind: K, a: Records[K] | null, b: Records[K] | null): boolean {
  if (!a || !b) return a === b;
  return a.expectedVersion === b.expectedVersion && sameOperationGeneration(a.attempt, b.attempt) &&
    (kind === "profile" || (a as AvailabilityRecord).pausedUntil === (b as AvailabilityRecord).pausedUntil);
}

async function digest(port: MerchantCommandRecoveryPort, kind: Kind, input: string): Promise<string> {
  const hash = await port.digest(input);
  if (typeof hash !== "string" || hash.length !== 64 || !/^[a-f0-9]{64}$/.test(hash)) return failure(kind, "INVALID");
  return hash;
}

async function open<K extends Kind>(port: MerchantCommandRecoveryPort, kind: K, actorId: string, storeId: string): Promise<Opened<K>> {
  if (!isIdentityActorId(actorId) || !isPublicId(storeId)) return failure(kind, "INVALID");
  const key = "bthwani.merchant.store-" + kind + "-attempt.v1." + await digest(port, kind, JSON.stringify([actorId, storeId]));
  return withMerchantCommandJournal(port, key, raw => parse(kind, raw), async journal => Object.freeze({ key, record: journal.attempt }), { prefix: kind.toUpperCase() + "_RECOVERY" });
}


type Prepared<K extends Kind, Command> = Readonly<{
  command: Command;
  fingerprintInput: string;
  record: (attempt: OperationAttempt) => Records[K];
}>;

// Profile and availability retain their own command semantics; both consume
// the same locked storage generation. No feature owns a second writer.
async function claim<K extends Kind, Command extends { operationId: string }>(
  port: MerchantCommandRecoveryPort, kind: K, opened: Opened<K>, journal: MerchantCommandJournal<Records[K]>, signal: AbortSignal,
  prepared: Prepared<K, Command>,
) {
  signal.throwIfAborted();
  const current = journal.attempt;
  if (!same(kind, current, opened.record)) return failure(kind, "CHANGED");
  const pending = current && !current.attempt.settled ? current : null;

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
  const fields = captureJsonRecord(scope, ["actorId", "storeId"]);
  if (!fields || !isIdentityActorId(fields.actorId) || !isPublicId(fields.storeId)) return Promise.reject(new Error("PROFILE_RECOVERY_INVALID"));
  return open(port, "profile", fields.actorId, fields.storeId);
}

export function openAvailabilityRecovery(port: MerchantCommandRecoveryPort, actorId: string, storeId: string): Promise<AvailabilityRecovery> {
  return open(port, "availability", actorId, storeId);
}

// Publication is a current policy denial, not a terminal stale-version receipt.
function profileRejection(error: unknown): "version" | "published" | null {
  if (!(error instanceof DshPublicError)) return null;
  if (error.status === 409 && error.code === "STORE_PROFILE_VERSION_CONFLICT") return "version";
  if (error.status === 403 && error.code === "STORE_PROFILE_PUBLISHED") return "published";
  return null;
}

export async function executeProfileChange(port: MerchantCommandRecoveryPort, opened: ProfileRecovery, draft: ProfileDraft,
  signal: AbortSignal, save: (command: MerchantStoreProfileChange) => Promise<unknown>,
  onDecision?: (outcome: "saved" | "version" | "published") => void): Promise<"saved" | "version" | "published"> {
  signal.throwIfAborted();
  const original = captureOpened("profile", opened);
  const fields = captureJsonRecord(draft, ["name", "description", "expectedVersion"]);
  if (!fields) return failure("profile", "INVALID");
  const pending = original.record && !original.record.attempt.settled ? original.record : null;
  const command = prepareMerchantStoreProfileChange({
    name: fields.name, description: fields.description, expectedVersion: pending?.expectedVersion ?? fields.expectedVersion,
    operationId: pending?.attempt.operationId ?? port.randomUUID(),
  });
  const prepared: Prepared<"profile", MerchantStoreProfileChange> = {
    command, fingerprintInput: JSON.stringify([command.expectedVersion, command.name, command.description]),
    record: attempt => ({ expectedVersion: command.expectedVersion, attempt }),
  };
  return executePrepared(port, "profile", original, signal, prepared, async command => {
    let outcome: "saved" | "version" | "published" = "saved";
    try { await save(command); }
    catch (error) {
      const rejection = profileRejection(error);
      if (!rejection) throw error;
      outcome = rejection;
    }
    return { outcome, terminal: outcome !== "published" };
  }, onDecision);
}

// One locked generation owns claim, dispatch and terminal settlement.
// Presentation retirement cannot erase an already confirmed owner outcome.
async function executePrepared<K extends Kind, Command extends { operationId: string }, Outcome>(
  port: MerchantCommandRecoveryPort, kind: K, original: Opened<K>, signal: AbortSignal,
  prepared: Prepared<K, Command>, decide: (command: Command, retry: boolean) => Promise<{ outcome: Outcome; terminal: boolean }>,
  onDecision?: (outcome: Outcome) => void,
): Promise<Outcome> {
  return withMerchantCommandJournal(port, original.key, raw => parse(kind, raw), async journal => {
    const { command, recovery, retry } = await claim(port, kind, original, journal, signal, prepared);
    signal.throwIfAborted();
    const decision = await decide(command, retry);
    if (decision.terminal) {
      try { await settle(kind, recovery, journal); }
      catch (error) { onDecision?.(decision.outcome); throw error; }
    }
    onDecision?.(decision.outcome);
    return decision.outcome;
  }, { prefix: kind.toUpperCase() + "_RECOVERY" });
}

export async function executeAvailabilityChange(port: MerchantCommandRecoveryPort, opened: AvailabilityRecovery, draft: AvailabilityDraft,
  signal: AbortSignal, save: (command: StoreOperationalChange) => Promise<void>): Promise<"saved" | "version" | "invalid"> {
  signal.throwIfAborted();
  const original = captureOpened("availability", opened);
  const fields = captureJsonRecord(draft, ["expectedVersion", "weekly", "preparationMinutes", "pausedUntil", "reason"]);
  if (!fields) return failure("availability", "INVALID");
  const pending = original.record && !original.record.attempt.settled ? original.record : null;
  const admitted = prepareStoreOperationalChange({
    ...fields, expectedVersion: pending?.expectedVersion ?? fields.expectedVersion,
    pausedUntil: pending ? pending.pausedUntil : fields.pausedUntil,
    operationId: pending?.attempt.operationId ?? port.randomUUID(),
  });
  // Sort the original owner's detached windows, retaining the historical fingerprint order.
  const weekly = [...admitted.weekly].sort((a, b) => a.weekday - b.weekday || a.opens - b.opens || a.closes - b.closes);
  Object.freeze(weekly);
  const command = Object.freeze({ ...admitted, weekly });
  const prepared: Prepared<"availability", StoreOperationalChange> = {
    command, fingerprintInput: JSON.stringify([command.expectedVersion, command.weekly, command.preparationMinutes, command.pausedUntil, command.reason]),
    record: attempt => ({ expectedVersion: command.expectedVersion, pausedUntil: command.pausedUntil ?? null, attempt }),
  };
  return executePrepared(port, "availability", original, signal, prepared, async (command, retry) => {
    let outcome: "saved" | "version" | "invalid" = "saved";
    try { await save(command); }
    catch (error) {
      if (error instanceof DshPublicError && error.status === 409 && error.code === "STORE_AVAILABILITY_VERSION_CONFLICT") outcome = "version";
      else if (!retry && error instanceof DshPublicError && error.status === 400 && error.code === "INVALID_OPERATIONAL_CHANGE") outcome = "invalid";
      else throw error;
    }
    return { outcome, terminal: true };
  });
}
