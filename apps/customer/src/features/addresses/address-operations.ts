import { type CustomerAddressChange, DshPublicError, evaluateDeliveryServiceability, getCustomerAddress, isCustomerAddressId, isPublicId, listCustomerAddresses, normalizeCustomerAddressChange, saveCustomerAddress } from "@bthwani/dsh";
import type { VerifiedIdentitySession } from "@bthwani/identity";
import type { createCustomerNativeSession } from "../access/customer-native-session.ts";
import { readNativeCustomerAdmission } from "../access/customer-owner-session.ts";
import { type ConstrainExpiry, type OwnerOperationClock, runCustomerOwnerOperation } from "../access/owner-operation-lifetime.ts";

type Admission = (signal: AbortSignal) => Promise<{ enabled: boolean; session: (VerifiedIdentitySession & { familyId?: string }) | null }>;
type NativeBinding = Readonly<{
  origin: string | null;
  readAdmission: Admission;
  withRead: ReturnType<typeof createCustomerNativeSession>["withRead"];
}>;

export const addressInvalid = () => new DshPublicError(400, "INVALID_REQUEST");
export const addressDenied = () => new DshPublicError(401, "UNAUTHORIZED");
export const addressUnavailable = () => new DshPublicError(503, "OWNER_UNAVAILABLE");
const addressUnknown = () => new DshPublicError(503, "OPERATION_RESULT_UNKNOWN");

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

// Only an exact, currently authorized rejection can clear a dispatched write.
export async function runAddressOperation<T>(signal: AbortSignal, kind: AddressOperation,
  operation: (lifetime: AbortSignal, dispatch: () => void, now: OwnerOperationClock, constrain: ConstrainExpiry) => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let dispatched = false;
  return runCustomerOwnerOperation(signal, 15000, (lifetime, check, now, constrain) =>
    operation(lifetime, () => { check(); dispatched = kind === "save"; }, now, constrain),
  (cause, interrupted, expired) => {
    if (dispatched && (interrupted || !definitiveAddressRejection(cause, kind))) throw addressUnknown();
    if (expired) throw addressDenied();
    if (!interrupted && (definitiveAddressRejection(cause, kind) ||
      (cause instanceof DshPublicError && cause.status === 401 && cause.code === "UNAUTHORIZED"))) throw cause;
    throw addressUnavailable();
  });
}

// Native entry binds the actual platform and existing Identity session owner.
export function createNativeAddressTransport(binding: NativeBinding) {
  const { origin, readAdmission, withRead } = binding;
  function verifyAddressSession(signal: AbortSignal, actor: string | undefined, familyId: string | undefined) {
    if (familyId !== undefined) return Promise.reject(addressDenied());
    return runAddressOperation(signal, "session", async (lifetime, _dispatch, now, constrain) => {
      const before = await readNativeCustomerAdmission(readAdmission, lifetime, actor, now);
      constrain(before.expiresAt, before.session);
      return before.session;
    });
  }

  async function execute<T extends { actorId: string }>(signal: AbortSignal, expected: string | undefined, kind: AddressOperation,
    operation: (origin: string, bearer: string, actor: string, lifetime: AbortSignal) => Promise<T>) {
    return runAddressOperation(signal, kind, async (lifetime, dispatch, now, constrain) => {
      if (origin === null) throw addressUnavailable();
      const before = await readNativeCustomerAdmission(readAdmission, lifetime, expected, now);
      constrain(before.expiresAt, before.session);
      const result = await withRead(lifetime, bearer => {
        if (before.expiresAt <= now()) throw addressDenied();
        dispatch();
        return operation(origin, bearer, before.session.actorId, lifetime);
      }, before.session.actorId);
      lifetime.throwIfAborted();
      if (result.kind !== "ready" && result.kind !== "settled-error") throw result.kind === "signed-out" ? addressDenied() : addressUnavailable();
      const expiresAt = Math.min(before.expiresAt, result.expiresAt);
      if (!Number.isFinite(expiresAt) || expiresAt <= now()) throw addressDenied();
      constrain(expiresAt);
      if (result.kind === "settled-error") {
        if (definitiveAddressRejection(result.error, kind)) throw new DshPublicError(result.error.status, result.error.code, expiresAt);
        throw addressUnavailable();
      }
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
