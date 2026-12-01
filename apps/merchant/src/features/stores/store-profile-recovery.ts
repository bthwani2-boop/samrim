import { DshPublicError, isPublicId, type MerchantStoreProfileChange, parseRegistrationAttempt, prepareMerchantStoreProfileChange, type RegistrationAttempt, sameRegistrationGeneration } from "@bthwani/dsh";
import { isIdentityActorId } from "@bthwani/identity";

export type ProfileRecoveryPort = {
  read: (key: string) => Promise<string | null>;
  write: (key: string, value: string) => Promise<void>;
  lock: <T>(key: string, action: () => Promise<T>) => Promise<T>;
  digest: (value: string) => Promise<string>;
  randomUUID: () => string;
};
type RecordValue = Readonly<{ expectedVersion: number; attempt: RegistrationAttempt }>;
export type ProfileRecovery = Readonly<{ key: string; record: RecordValue | null }>;
type Draft = Omit<MerchantStoreProfileChange, "operationId">;

// Distinguish current publication denial from a terminal stale-version
// rejection. A later withdrawal may admit the original pending command.
export function profileRejection(error: unknown): "version" | "published" | null {
  if (!(error instanceof DshPublicError)) return null;
  if (error.status === 409 && error.code === "STORE_PROFILE_VERSION_CONFLICT") return "version";
  if (error.status === 403 && error.code === "STORE_PROFILE_PUBLISHED") return "published";
  return null;
}

function parse(raw: string | null): RecordValue | null {
  if (raw === null) return null;
  try {
    if (raw.length > 256) throw new Error();
    const value = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value) ||
      JSON.stringify(value) !== raw || Object.keys(value).length !== 2 ||
      !Object.hasOwn(value, "expectedVersion") || !Object.hasOwn(value, "attempt") ||
      !Number.isSafeInteger(value.expectedVersion) || value.expectedVersion < 1 ||
      value.expectedVersion >= Number.MAX_SAFE_INTEGER) throw new Error();
    const attempt = parseRegistrationAttempt(JSON.stringify(value.attempt));
    if (!attempt) throw new Error();
    return { expectedVersion: value.expectedVersion, attempt };
  } catch {
    throw new Error("PROFILE_RECOVERY_INVALID");
  }
}

function same(a: RecordValue | null, b: RecordValue | null): boolean {
  if (!a || !b) return a === b;
  return a.expectedVersion === b.expectedVersion && sameRegistrationGeneration(a.attempt, b.attempt);
}
async function digest(port: ProfileRecoveryPort, value: string): Promise<string> {
  const hash = await port.digest(value);
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error("PROFILE_RECOVERY_INVALID");
  return hash;
}

export async function openProfileRecovery(port: ProfileRecoveryPort, scope: { actorId: string; storeId: string }): Promise<ProfileRecovery> {
  if (!isIdentityActorId(scope.actorId) || !isPublicId(scope.storeId)) throw new Error("PROFILE_RECOVERY_INVALID");
  const key = "bthwani.merchant.store-profile-attempt.v1." + await digest(port, JSON.stringify([scope.actorId, scope.storeId]));
  return port.lock(key, async () => ({ key, record: parse(await port.read(key)) }));
}

export async function claimProfileChange(port: ProfileRecoveryPort, opened: ProfileRecovery, draft: Draft, signal: AbortSignal) {
  signal.throwIfAborted();
  return port.lock(opened.key, async () => {
    signal.throwIfAborted();
    const current = parse(await port.read(opened.key));
    signal.throwIfAborted();
    if (!same(current, opened.record)) throw new Error("PROFILE_RECOVERY_CHANGED");
    const pending = current && !current.attempt.settled ? current : null;
    const expectedVersion = pending?.expectedVersion ?? draft.expectedVersion;
    const command = prepareMerchantStoreProfileChange({
      name: draft.name, description: draft.description, expectedVersion,
      operationId: pending?.attempt.operationId ?? port.randomUUID(),
    });
    const fingerprint = await digest(port, JSON.stringify([command.expectedVersion, command.name, command.description]));
    signal.throwIfAborted();
    if (pending && pending.attempt.fingerprint !== fingerprint) throw new Error("PROFILE_RECOVERY_MISMATCH");
    const record = pending ?? { expectedVersion, attempt: { operationId: command.operationId, fingerprint } };
    if (!pending) {
      const raw = JSON.stringify(record);
      parse(raw);
      await port.write(opened.key, raw);
    }
    signal.throwIfAborted();
    return { command, recovery: { key: opened.key, record } };
  });
}

// Keep the settled generation, rather than deleting storage: an older form
// that opened before this command cannot silently create a replacement.
export async function settleProfileChange(port: ProfileRecoveryPort, claimed: ProfileRecovery): Promise<void> {
  await port.lock(claimed.key, async () => {
    const current = parse(await port.read(claimed.key));
    if (!current || !claimed.record) throw new Error("PROFILE_RECOVERY_CHANGED");
    const settled: RecordValue = { expectedVersion: claimed.record.expectedVersion, attempt: { ...claimed.record.attempt, settled: true } };
    if (same(current, settled)) return;
    if (!same(current, claimed.record)) throw new Error("PROFILE_RECOVERY_CHANGED");
    await port.write(claimed.key, JSON.stringify(settled));
  });
}
