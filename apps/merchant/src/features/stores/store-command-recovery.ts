import { DshPublicError, isDateTime, isPublicId, type MerchantStoreProfileChange, parseRegistrationAttempt, prepareMerchantStoreProfileChange, prepareStoreOperationalChange, type RegistrationAttempt, type StoreOperationalChange, sameRegistrationGeneration } from "@bthwani/dsh";
import { isIdentityActorId } from "@bthwani/identity";

export type StoreRecoveryPort = Readonly<{
  read: (key: string) => Promise<string | null>;
  write: (key: string, value: string) => Promise<void>;
  lock: <T>(key: string, action: () => Promise<T>) => Promise<T>;
  digest: (value: string) => Promise<string>;
  randomUUID: () => string;
}>;

type Kind = "profile" | "availability";
type ProfileRecord = Readonly<{ expectedVersion: number; attempt: RegistrationAttempt }>;
type AvailabilityRecord = ProfileRecord & Readonly<{ pausedUntil: string | null }>;
type Records = { profile: ProfileRecord; availability: AvailabilityRecord };
type Opened<K extends Kind> = Readonly<{ key: string; record: Records[K] | null }>;
export type ProfileRecovery = Opened<"profile">;
export type AvailabilityRecovery = Opened<"availability">;
type ProfileDraft = Omit<MerchantStoreProfileChange, "operationId">;
type AvailabilityDraft = Omit<StoreOperationalChange, "operationId"> & { pausedUntil: string | null };

function failure(kind: Kind, reason: "INVALID" | "CHANGED" | "MISMATCH" | "UNCONFIRMED"): never {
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

async function digest(port: StoreRecoveryPort, kind: Kind, input: string): Promise<string> {
  const hash = await port.digest(input);
  if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) return failure(kind, "INVALID");
  return hash;
}

async function open<K extends Kind>(port: StoreRecoveryPort, kind: K, actorId: string, storeId: string): Promise<Opened<K>> {
  if (!isIdentityActorId(actorId) || !isPublicId(storeId)) return failure(kind, "INVALID");
  const key = "bthwani.merchant.store-" + kind + "-attempt.v1." + await digest(port, kind, JSON.stringify([actorId, storeId]));
  return port.lock(key, async () => Object.freeze({ key, record: parse(kind, await port.read(key)) }));
}


type Prepared<K extends Kind, Command> = Readonly<{
  command: Command;
  fingerprintInput: string;
  record: (attempt: RegistrationAttempt) => Records[K];
}>;

// A storage acknowledgement alone is not a durable generation. Compare
// the exact bytes under the existing native lock before replacing them,
// then read back the exact successor before allowing dispatch or settlement.
// A lost acknowledgement or contradictory readback is never retried here.
async function confirmCurrent(port: StoreRecoveryPort, kind: Kind, key: string, expected: string | null) {
  if (await port.read(key) !== expected) return failure(kind, "CHANGED");
}

async function replaceGeneration(port: StoreRecoveryPort, kind: Kind, key: string,
  expected: string | null, next: string, signal?: AbortSignal) {
  await confirmCurrent(port, kind, key, expected);
  signal?.throwIfAborted();
  await port.write(key, next);
  if (await port.read(key) !== next) return failure(kind, "UNCONFIRMED");
}

// Both profile and availability use one claim and transition protocol.
// Retain the original durable version and operationId on retries; a claim
// that cannot be confirmed is never handed to the owner transport.
async function claim<K extends Kind, Command extends { operationId: string }>(
  port: StoreRecoveryPort, kind: K, opened: Opened<K>, signal: AbortSignal,
  prepare: (pending: Records[K] | null, operationId: string) => Prepared<K, Command>,
) {
  signal.throwIfAborted();
  const raw = await port.read(opened.key);
  const current = parse(kind, raw);
  signal.throwIfAborted();
  if (!same(kind, current, opened.record)) return failure(kind, "CHANGED");
  const pending = current && !current.attempt.settled ? current : null;
  const prepared = prepare(pending, pending?.attempt.operationId ?? port.randomUUID());
  const fingerprint = await digest(port, kind, prepared.fingerprintInput);
  signal.throwIfAborted();
  if (pending && pending.attempt.fingerprint !== fingerprint) return failure(kind, "MISMATCH");
  let record: Records[K];
  if (pending) {
    await confirmCurrent(port, kind, opened.key, raw);
    record = pending;
  } else {
    const next = JSON.stringify(prepared.record({ operationId: prepared.command.operationId, fingerprint }));
    const admitted = parse(kind, next);
    if (!admitted) return failure(kind, "INVALID");
    await replaceGeneration(port, kind, opened.key, raw, next, signal);
    record = admitted;
  }
  signal.throwIfAborted();
  return { command: prepared.command, recovery: Object.freeze({ key: opened.key, record }), retry: pending !== null };
}

// Only a terminal owner outcome may settle the exact claimed generation.
// Keep the existing marker format and reject stale forms without erasing
// or replacing any successor. Completion requires storage readback.
async function settle<K extends Kind>(port: StoreRecoveryPort, kind: K, claimed: Opened<K>) {
  const raw = await port.read(claimed.key);
  const current = parse(kind, raw);
  if (!current || !claimed.record) return failure(kind, "CHANGED");
  const settled: Records[K] = { ...claimed.record, attempt: { ...claimed.record.attempt, settled: true } };
  if (same(kind, current, settled)) return;
  if (!same(kind, current, claimed.record)) return failure(kind, "CHANGED");
  await replaceGeneration(port, kind, claimed.key, raw, JSON.stringify(settled));
}

export function openProfileRecovery(port: StoreRecoveryPort, scope: { actorId: string; storeId: string }): Promise<ProfileRecovery> {
  return open(port, "profile", scope.actorId, scope.storeId);
}

export function openAvailabilityRecovery(port: StoreRecoveryPort, actorId: string, storeId: string): Promise<AvailabilityRecovery> {
  return open(port, "availability", actorId, storeId);
}

// Publication is a current policy denial, not a terminal stale-version receipt.
export function profileRejection(error: unknown): "version" | "published" | null {
  if (!(error instanceof DshPublicError)) return null;
  if (error.status === 409 && error.code === "STORE_PROFILE_VERSION_CONFLICT") return "version";
  if (error.status === 403 && error.code === "STORE_PROFILE_PUBLISHED") return "published";
  return null;
}

export async function claimProfileChange(port: StoreRecoveryPort, opened: ProfileRecovery, draft: ProfileDraft, signal: AbortSignal) {
  signal.throwIfAborted();
  return port.lock(opened.key, async () => {
    const { command, recovery } = await claim(port, "profile", opened, signal, (pending, operationId) => {
      const command = prepareMerchantStoreProfileChange({
        name: draft.name, description: draft.description, expectedVersion: pending?.expectedVersion ?? draft.expectedVersion, operationId,
      });
      return {
        command, fingerprintInput: JSON.stringify([command.expectedVersion, command.name, command.description]),
        record: attempt => ({ expectedVersion: command.expectedVersion, attempt }),
      };
    });
    return { command, recovery };
  });
}

export async function settleProfileChange(port: StoreRecoveryPort, claimed: ProfileRecovery): Promise<void> {
  await port.lock(claimed.key, () => settle(port, "profile", claimed));
}

export async function executeAvailabilityChange(port: StoreRecoveryPort, opened: AvailabilityRecovery, draft: AvailabilityDraft,
  signal: AbortSignal, save: (command: StoreOperationalChange) => Promise<void>): Promise<"saved" | "version" | "invalid"> {
  signal.throwIfAborted();
  return port.lock(opened.key, async () => {
    const { command, recovery, retry } = await claim(port, "availability", opened, signal, (pending, operationId) => {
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
    await settle(port, "availability", recovery);
    return outcome;
  });
}
