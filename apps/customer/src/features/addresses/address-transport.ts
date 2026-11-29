import {
  type CustomerAddressChange, evaluateDeliveryServiceability, getCustomerAddress,
  isCustomerAddressId, listCustomerAddresses, normalizeCustomerAddressChange, saveCustomerAddress,
} from "@bthwani/dsh";
import { isDevice } from "expo-device";
import { Platform } from "react-native";
import { readCustomerAdmission, withVerifiedNativeCustomerRead } from "../access/customer-session-transport";
import { addressDenied, addressInvalid, addressUnavailable, runAddressOperation, verifyAddressActor } from "./address-session.ts";

function ownerOrigin(): string {
  const identity = process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_IDENTITY_ORIGIN;
  const dsh = process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_DSH_ORIGIN;
  // Keep the same explicitly isolated Android emulator admission as the
  // other private Customer owner operations; never infer a public fallback.
  if (Platform.OS !== "android" || isDevice !== false || !identity || !dsh ||
    !/^http:\/\/10\.0\.2\.2:[1-9][0-9]{0,4}$/.test(identity) ||
    !/^http:\/\/10\.0\.2\.2:[1-9][0-9]{0,4}$/.test(dsh)) throw addressUnavailable();
  try {
    const i = new URL(identity), d = new URL(dsh);
    if (i.origin === identity && d.origin === dsh && i.port !== d.port) return dsh;
  } catch { /* Reject invalid destination. */ }
  throw addressUnavailable();
}

export function verifyAddressSession(signal: AbortSignal, actor?: string) {
  return runAddressOperation(signal, false, lifetime => verifyAddressActor(readCustomerAdmission, lifetime, actor));
}

async function execute<T extends { actorId: string }>(signal: AbortSignal, expected: string | undefined, mutation: boolean,
  operation: (origin: string, bearer: string, actor: string, lifetime: AbortSignal) => Promise<T>) {
  return runAddressOperation(signal, mutation, async (lifetime, dispatch) => {
    const origin = ownerOrigin();
    const before = await verifyAddressActor(readCustomerAdmission, lifetime, expected);
    const result = await withVerifiedNativeCustomerRead(lifetime, async bearer => {
      dispatch();
      try {
        const value = await operation(origin, bearer, before.actorId, lifetime);
        return { actorId: value.actorId, value, error: null } as const;
      } catch (error) {
        // Keep the exact owner rejection inside the verified readback scope.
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

export async function readVerifiedAddresses(signal: AbortSignal, actor?: string, after?: string) {
  if (after !== undefined && !isCustomerAddressId(after)) throw addressInvalid();
  const result = await execute(signal, actor, false, (origin, bearer, current, lifetime) =>
    listCustomerAddresses(origin, bearer, current, after, lifetime));
  return { page: result.value, expiresAt: result.expiresAt };
}
export async function readVerifiedAddress(signal: AbortSignal, actor: string, id: string) {
  if (!isCustomerAddressId(id)) throw addressInvalid();
  const result = await execute(signal, actor, false, (origin, bearer, current, lifetime) =>
    getCustomerAddress(origin, bearer, current, id, lifetime));
  return { address: result.value.address, expiresAt: result.expiresAt };
}
export async function writeVerifiedAddress(actor: string, id: string, change: CustomerAddressChange, signal: AbortSignal) {
  const command = normalizeCustomerAddressChange(change);
  if (!isCustomerAddressId(id) || !command) throw addressInvalid();
  const result = await execute(signal, actor, true, (origin, bearer, current, lifetime) =>
    saveCustomerAddress(origin, bearer, current, id, command, lifetime));
  return result.value;
}
export async function readVerifiedDeliveryServiceability(actor: string, store: string, address: string, signal: AbortSignal) {
  if (!isCustomerAddressId(address) || typeof store !== "string" || !/^[a-z0-9-]{1,64}$/.test(store)) throw addressInvalid();
  const result = await execute(signal, actor, false, (origin, bearer, current, lifetime) =>
    evaluateDeliveryServiceability(origin, bearer, current, store, address, lifetime));
  return result.value;
}
