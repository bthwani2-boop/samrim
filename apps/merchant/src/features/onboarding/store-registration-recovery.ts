import { type PendingRegistration, parseRegistrationAttempt, type RegistrationAttempt, sameRegistrationGeneration } from "@bthwani/dsh";
import { isIdentityActorId } from "@bthwani/identity";

export type StoreRegistrationRecoveryPort = Readonly<{
  read: (key: string) => Promise<string | null>;
  write: (key: string, value: string) => Promise<void>;
  lock: <T>(key: string, action: () => Promise<T>) => Promise<T>;
  digest: (value: string) => Promise<string>;
  randomUUID: () => string;
}>;
export type StoreRegistrationRecovery = Readonly<{ key: string; record: RegistrationAttempt | null }>;
type Claim = { status: "claimed"; pending: PendingRegistration } | { status: "changed" } | { status: "mismatch" };

async function fingerprint(port: StoreRegistrationRecoveryPort, input: string) {
  const value = await port.digest(input);
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) throw Error("REGISTRATION_RECOVERY_INVALID");
  return value;
}

export async function openStoreRegistrationRecovery(port: StoreRegistrationRecoveryPort, actorId: string): Promise<StoreRegistrationRecovery> {
  if (!isIdentityActorId(actorId)) throw Error("REGISTRATION_RECOVERY_INVALID");
  const key = "bthwani.merchant.store-registration.pending.v1." + await fingerprint(port, actorId);
  return port.lock(key, async () => Object.freeze({ key, record: parseRegistrationAttempt(await port.read(key)) }));
}

// All transitions use the original exclusion authority. Storage is evidence,
// not owner admission. Acknowledged writes require exact readback.
async function reconcile(port: StoreRegistrationRecoveryPort, key: string, observed: string | null,
  next?: RegistrationAttempt, signal?: AbortSignal): Promise<boolean> {
  const current = await port.read(key);
  signal?.throwIfAborted();
  if (current !== observed) return false;
  if (next) {
    const encoded = JSON.stringify(next);
    parseRegistrationAttempt(encoded);
    await port.write(key, encoded);
    if (await port.read(key) !== encoded) throw Error("REGISTRATION_RECOVERY_UNCONFIRMED");
  }
  signal?.throwIfAborted();
  return true;
}

export async function claimStoreRegistration(port: StoreRegistrationRecoveryPort, opened: StoreRegistrationRecovery,
  signature: string, signal: AbortSignal): Promise<Claim> {
  signal.throwIfAborted();
  const hash = await fingerprint(port, signature);
  return port.lock(opened.key, async () => {
    signal.throwIfAborted();
    const raw = await port.read(opened.key);
    const current = parseRegistrationAttempt(raw);
    signal.throwIfAborted();
    if (!sameRegistrationGeneration(current, opened.record)) return { status: "changed" };
    const previous = current && !current.settled ? current : null;
    if (previous && previous.fingerprint !== hash) return { status: "mismatch" };
    const pending = previous ?? { fingerprint: hash, operationId: port.randomUUID() };
    if (!await reconcile(port, opened.key, raw, previous ? undefined : pending, signal)) return { status: "changed" };
    return { status: "claimed", pending };
  });
}

export async function currentStoreRegistration(port: StoreRegistrationRecoveryPort, opened: StoreRegistrationRecovery,
  signal: AbortSignal): Promise<boolean> {
  return port.lock(opened.key, async () => {
    signal.throwIfAborted();
    const raw = await port.read(opened.key);
    const current = parseRegistrationAttempt(raw);
    if (!sameRegistrationGeneration(current, opened.record)) return false;
    return reconcile(port, opened.key, raw, undefined, signal);
  });
}

export async function settleStoreRegistration(port: StoreRegistrationRecoveryPort, key: string, pending: PendingRegistration): Promise<RegistrationAttempt> {
  return port.lock(key, async () => {
    const raw = await port.read(key);
    const current = parseRegistrationAttempt(raw);
    const settled = { ...pending, settled: true as const };
    const alreadySettled = sameRegistrationGeneration(current, settled);
    if ((!alreadySettled && !sameRegistrationGeneration(current, pending)) ||
      !await reconcile(port, key, raw, alreadySettled ? undefined : settled)) throw Error("REGISTRATION_GENERATION_CHANGED");
    return settled;
  });
}
