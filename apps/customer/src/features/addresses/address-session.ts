import {
  type CustomerAddressChange, DshPublicError, evaluateDeliveryServiceability, getCustomerAddress,
  isCustomerAddressId, listCustomerAddresses, normalizeCustomerAddressChange, saveCustomerAddress,
} from "@bthwani/dsh";
import type { VerifiedIdentitySession } from "@bthwani/identity";
import type { createCustomerNativeSession } from "../access/customer-native-session.ts";

type Admission = (signal: AbortSignal) => Promise<{ enabled: boolean; session: VerifiedIdentitySession | null }>;
type NativeBinding = Readonly<{
  platform: string;
  isDevice: boolean;
  identityOrigin: string | undefined;
  dshOrigin: string | undefined;
  readAdmission: Admission;
  withRead: ReturnType<typeof createCustomerNativeSession>["withRead"];
}>;

export const addressInvalid = () => new DshPublicError(400, "INVALID_REQUEST");
export const addressDenied = () => new DshPublicError(401, "UNAUTHORIZED");
export const addressUnavailable = () => new DshPublicError(503, "OWNER_UNAVAILABLE");
const addressUnknown = () => new DshPublicError(503, "OPERATION_RESULT_UNKNOWN");

export async function verifyAddressActor(admit: Admission, signal: AbortSignal, expected?: string) {
  signal.throwIfAborted();
  const state = await admit(signal);
  signal.throwIfAborted();
  if (!state.enabled) throw addressUnavailable();
  const session = state.session;
  if (session?.role !== "customer" || (expected !== undefined && session.actorId !== expected) ||
      !(Date.parse(session.sessionExpiresAt) > Date.now())) throw addressDenied();
  return session;
}

export function definitiveAddressRejection(cause: unknown): cause is DshPublicError {
  return cause instanceof DshPublicError && (
    (cause.status === 400 && cause.code === "INVALID_REQUEST") ||
    (cause.status === 404 && cause.code === "CITY_UNAVAILABLE") ||
    (cause.status === 409 && cause.code === "ADDRESS_VERSION_CONFLICT"));
}

// One lifetime across session verification, owner exchange and readback.
// Only an exact, currently authorized rejection can clear a dispatched write.
export async function runAddressOperation<T>(signal: AbortSignal, mutation: boolean,
  operation: (lifetime: AbortSignal, dispatch: () => void) => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const lifetime = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
  let dispatched = false;
  let interrupt: (() => void) | undefined;
  const stopped = new Promise<never>((_, reject) => {
    interrupt = () => reject(dispatched ? addressUnknown() : addressUnavailable());
    lifetime.addEventListener("abort", interrupt, { once: true });
  });
  try {
    const value = await Promise.race([operation(lifetime, () => {
      lifetime.throwIfAborted();
      dispatched = mutation;
    }), stopped]);
    lifetime.throwIfAborted();
    return value;
  } catch (cause) {
    if (dispatched && (lifetime.aborted || !definitiveAddressRejection(cause))) throw addressUnknown();
    if (cause instanceof DshPublicError) throw cause;
    signal.throwIfAborted();
    throw addressUnavailable();
  } finally {
    if (interrupt) lifetime.removeEventListener("abort", interrupt);
  }
}

// The native entry binds the actual platform and existing Identity session owner.
// No global loader, test mode or alternate SDK is involved.
export function createNativeAddressTransport(binding: NativeBinding) {
  const { platform, isDevice, identityOrigin, dshOrigin, readAdmission, withRead } = binding;
  function ownerOrigin(): string {
    if (platform !== "android" || isDevice !== false || !identityOrigin || !dshOrigin ||
      !/^http:\/\/10\.0\.2\.2:[1-9][0-9]{0,4}$/.test(identityOrigin) ||
      !/^http:\/\/10\.0\.2\.2:[1-9][0-9]{0,4}$/.test(dshOrigin)) throw addressUnavailable();
    try {
      const identity = new URL(identityOrigin), dsh = new URL(dshOrigin);
      if (identity.origin === identityOrigin && dsh.origin === dshOrigin && identity.port !== dsh.port) return dshOrigin;
    } catch { /* Reject invalid destination. */ }
    throw addressUnavailable();
  }

  function verifyAddressSession(signal: AbortSignal, actor?: string) {
    return runAddressOperation(signal, false, lifetime => verifyAddressActor(readAdmission, lifetime, actor));
  }

  async function execute<T extends { actorId: string }>(signal: AbortSignal, expected: string | undefined, mutation: boolean,
    operation: (origin: string, bearer: string, actor: string, lifetime: AbortSignal) => Promise<T>) {
    return runAddressOperation(signal, mutation, async (lifetime, dispatch) => {
      const origin = ownerOrigin();
      const before = await verifyAddressActor(readAdmission, lifetime, expected);
      const result = await withRead(lifetime, async bearer => {
        dispatch();
        try {
          const value = await operation(origin, bearer, before.actorId, lifetime);
          return { actorId: value.actorId, value, error: null } as const;
        } catch (error) {
          return { actorId: before.actorId, value: null, error } as const;
        }
      }, before.actorId);
      lifetime.throwIfAborted();
      if (result.kind !== "ready") throw result.kind === "signed-out" ? addressDenied() : addressUnavailable();
      const expiresAt = Math.min(Date.parse(before.sessionExpiresAt), result.expiresAt);
      if (!(expiresAt > Date.now()) || result.value.actorId !== before.actorId) throw addressDenied();
      if (result.value.value === null) throw result.value.error;
      return { value: result.value.value, expiresAt };
    });
  }

  async function readVerifiedAddresses(signal: AbortSignal, actor?: string, after?: string) {
    if (after !== undefined && !isCustomerAddressId(after)) throw addressInvalid();
    const result = await execute(signal, actor, false, (origin, bearer, current, lifetime) =>
      listCustomerAddresses(origin, bearer, current, after, lifetime));
    return { page: result.value, expiresAt: result.expiresAt };
  }

  async function readVerifiedAddress(signal: AbortSignal, actor: string, id: string) {
    if (!isCustomerAddressId(id)) throw addressInvalid();
    const result = await execute(signal, actor, false, (origin, bearer, current, lifetime) =>
      getCustomerAddress(origin, bearer, current, id, lifetime));
    return { address: result.value.address, expiresAt: result.expiresAt };
  }

  async function writeVerifiedAddress(actor: string, id: string, change: CustomerAddressChange, signal: AbortSignal) {
    const command = normalizeCustomerAddressChange(change);
    if (!isCustomerAddressId(id) || !command) throw addressInvalid();
    const result = await execute(signal, actor, true, (origin, bearer, current, lifetime) =>
      saveCustomerAddress(origin, bearer, current, id, command, lifetime));
    return result.value;
  }

  async function readVerifiedDeliveryServiceability(actor: string, store: string, address: string, signal: AbortSignal) {
    if (!isCustomerAddressId(address) || typeof store !== "string" || !/^[a-z0-9-]{1,64}$/.test(store)) throw addressInvalid();
    const result = await execute(signal, actor, false, (origin, bearer, current, lifetime) =>
      evaluateDeliveryServiceability(origin, bearer, current, store, address, lifetime));
    return result.value;
  }

  return { verifyAddressSession, readVerifiedAddresses, readVerifiedAddress, writeVerifiedAddress, readVerifiedDeliveryServiceability };
}
