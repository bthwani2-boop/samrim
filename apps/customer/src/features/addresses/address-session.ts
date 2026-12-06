import { type CustomerAddressChange, DshPublicError, evaluateDeliveryServiceability, getCustomerAddress, isCustomerAddressId, isolatedNativeDshOrigin, isPublicId, listCustomerAddresses, normalizeCustomerAddressChange, saveCustomerAddress } from "@bthwani/dsh";
import { IdentityClientError, identitySessionExpiryMilliseconds, type VerifiedIdentitySession } from "@bthwani/identity";
import type { createCustomerNativeSession } from "../access/customer-native-session.ts";

type Admission = (signal: AbortSignal) => Promise<{ enabled: boolean; session: (VerifiedIdentitySession & { familyId?: string }) | null }>;
type NativeBinding = Readonly<{
  platform: string;
  isDevice: boolean;
  development: boolean;
  identityOrigin: string | undefined;
  dshOrigin: string | undefined;
  readAdmission: Admission;
  withRead: ReturnType<typeof createCustomerNativeSession>["withRead"];
}>;

export const addressInvalid = () => new DshPublicError(400, "INVALID_REQUEST");
export const addressDenied = () => new DshPublicError(401, "UNAUTHORIZED");
export const addressUnavailable = () => new DshPublicError(503, "OWNER_UNAVAILABLE");
const addressUnknown = () => new DshPublicError(503, "OPERATION_RESULT_UNKNOWN");

function addressIdentityDenial(cause: unknown): cause is IdentityClientError {
  return cause instanceof IdentityClientError && (
    (cause.status === 401 && cause.code === "UNAUTHORIZED") ||
    (cause.status === 403 && cause.code === "FORBIDDEN"));
}

async function verifyAddressActor(admit: Admission, signal: AbortSignal, expected?: string) {
  signal.throwIfAborted();
  const state = await admit(signal).catch(cause => {
    signal.throwIfAborted();
    throw addressIdentityDenial(cause) ? addressDenied() : addressUnavailable();
  });
  signal.throwIfAborted();
  if (!state.enabled) throw addressUnavailable();
  const session = state.session;
  const expiresAt = identitySessionExpiryMilliseconds(session?.sessionExpiresAt);
  if (session?.role !== "customer" || (expected !== undefined && session.actorId !== expected) ||
      expiresAt === null || expiresAt <= Date.now()) throw addressDenied();
  return { session, expiresAt };
}

// Admit only exact operation-specific DSH rejections, never a Commerce
// authorization status as evidence of Identity session loss.
export type AddressOperation = "session" | "list" | "read" | "serviceability" | "save";

export function definitiveAddressRejection(cause: unknown, kind: AddressOperation): cause is DshPublicError {
  return cause instanceof DshPublicError && (
    (cause.status === 400 && cause.code === "INVALID_REQUEST") ||
    (kind === "save"
      ? (cause.status === 404 && cause.code === "CITY_UNAVAILABLE") ||
        (cause.status === 409 && cause.code === "ADDRESS_VERSION_CONFLICT")
      : kind === "read" && cause.status === 404 && cause.code === "ADDRESS_NOT_FOUND"));
}

// One lifetime across session verification, owner exchange and readback.
// Only an exact, currently authorized rejection can clear a dispatched write.
export async function runAddressOperation<T>(signal: AbortSignal, kind: AddressOperation,
  operation: (lifetime: AbortSignal, dispatch: () => void) => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const deadline = new AbortController();
  const cutoff = performance.now() + 15000;
  const lifetime = AbortSignal.any([signal, deadline.signal]);
  const check = () => {
    if (performance.now() >= cutoff) deadline.abort();
    lifetime.throwIfAborted();
  };
  const timer = setTimeout(() => deadline.abort(), 15000);
  let dispatched = false;
  let interrupt!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    interrupt = () => reject(dispatched ? addressUnknown() : addressUnavailable());
    lifetime.addEventListener("abort", interrupt, { once: true });
  });
  try {
    const value = await Promise.race([operation(lifetime, () => {
      check();
      dispatched = kind === "save";
    }), stopped]);
    check();
    return value;
  } catch (cause) {
    if (performance.now() >= cutoff) deadline.abort();
    if (dispatched && (lifetime.aborted || !definitiveAddressRejection(cause, kind))) throw addressUnknown();
    if (lifetime.aborted) throw addressUnavailable();
    if (definitiveAddressRejection(cause, kind) ||
      (cause instanceof DshPublicError && cause.status === 401 && cause.code === "UNAUTHORIZED")) throw cause;
    throw addressUnavailable();
  } finally {
    clearTimeout(timer);
    lifetime.removeEventListener("abort", interrupt);
  }
}

// Native entry binds the actual platform and existing Identity session owner.
export function createNativeAddressTransport(binding: NativeBinding) {
  const { platform, isDevice, identityOrigin, dshOrigin, development, readAdmission, withRead } = binding;
  function verifyAddressSession(signal: AbortSignal, actor: string | undefined, familyId: string | undefined) {
    if (familyId !== undefined) return Promise.reject(addressDenied());
    return runAddressOperation(signal, "session", async lifetime => (await verifyAddressActor(readAdmission, lifetime, actor)).session);
  }

  async function execute<T extends { actorId: string }>(signal: AbortSignal, expected: string | undefined, kind: AddressOperation,
    operation: (origin: string, bearer: string, actor: string, lifetime: AbortSignal) => Promise<T>) {
    return runAddressOperation(signal, kind, async (lifetime, dispatch) => {
      const origin = isolatedNativeDshOrigin(platform, isDevice, identityOrigin, dshOrigin, development);
      if (origin === null) throw addressUnavailable();
      const before = await verifyAddressActor(readAdmission, lifetime, expected);
      // The canonical native session owner revalidates even rejected callbacks.
      const result = await withRead(lifetime, bearer => {
        dispatch();
        return operation(origin, bearer, before.session.actorId, lifetime).catch(cause => {
          throw definitiveAddressRejection(cause, kind) ? cause : addressUnavailable();
        });
      }, before.session.actorId);
      lifetime.throwIfAborted();
      if (result.kind !== "ready") throw result.kind === "signed-out" ? addressDenied() : addressUnavailable();
      const expiresAt = Math.min(before.expiresAt, result.expiresAt);
      if (!(expiresAt > Date.now())) throw addressDenied();
      if (result.value.actorId !== before.session.actorId) throw addressUnavailable();
      return { value: result.value, expiresAt };
    });
  }

  async function readVerifiedAddresses(signal: AbortSignal, actor?: string, after?: string, familyId?: string) {
    if (familyId !== undefined) throw addressDenied();
    if (after !== undefined && !isCustomerAddressId(after)) throw addressInvalid();
    const result = await execute(signal, actor, "list", (origin, bearer, current, lifetime) =>
      listCustomerAddresses(origin, bearer, current, after, lifetime));
    return { page: result.value, expiresAt: result.expiresAt, familyId: undefined as string | undefined };
  }

  async function readVerifiedAddress(signal: AbortSignal, actor: string, id: string, familyId?: string) {
    if (familyId !== undefined) throw addressDenied();
    if (!isCustomerAddressId(id)) throw addressInvalid();
    const result = await execute(signal, actor, "read", (origin, bearer, current, lifetime) =>
      getCustomerAddress(origin, bearer, current, id, lifetime));
    return { address: result.value.address, expiresAt: result.expiresAt };
  }

  async function writeVerifiedAddress(actor: string, id: string, change: CustomerAddressChange, signal: AbortSignal, familyId?: string) {
    if (familyId !== undefined) throw addressDenied();
    const command = normalizeCustomerAddressChange(change);
    if (!isCustomerAddressId(id) || !command) throw addressInvalid();
    const result = await execute(signal, actor, "save", (origin, bearer, current, lifetime) =>
      saveCustomerAddress(origin, bearer, current, id, command, lifetime));
    return result.value;
  }

  async function readVerifiedDeliveryServiceability(actor: string, store: string, address: string, signal: AbortSignal, familyId?: string) {
    if (familyId !== undefined) throw addressDenied();
    if (!isCustomerAddressId(address) || !isPublicId(store)) throw addressInvalid();
    const result = await execute(signal, actor, "serviceability", (origin, bearer, current, lifetime) =>
      evaluateDeliveryServiceability(origin, bearer, current, store, address, lifetime));
    return result;
  }

  return { verifyAddressSession, readVerifiedAddresses, readVerifiedAddress, writeVerifiedAddress, readVerifiedDeliveryServiceability };
}
