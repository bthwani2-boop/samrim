import { confirmStoreOperationalResult, DshPublicError, getStoreOperationalAvailability, isPublicId, parseStoreOperationalAvailability, prepareStoreOperationalChange, type StoreOperationalAvailability, type StoreOperationalChange, updateStoreOperationalAvailability } from "@bthwani/dsh";
import { isIdentityActorId } from "@bthwani/identity";
import { Platform } from "react-native";
import { withNativeMerchantSession } from "../access/admission-transport";
import { requestMerchantOwnerDocument } from "../access/merchant-owner-web.ts";

const availabilityByteLimit = 32 * 1024;

/** Read-only DSH projection, bound to the active Merchant context on every platform. */
export async function readMerchantAvailability(storeId: string, signal: AbortSignal, actorId: string): Promise<StoreOperationalAvailability> {
  if (!isPublicId(storeId)) throw new DshPublicError(400, "STORE_ID_INVALID");
  if (!isIdentityActorId(actorId)) throw new DshPublicError(403, "MERCHANT_CONTEXT_CHANGED");
  if (signal.aborted) throw new DshPublicError(0, "OWNER_RESPONSE_STALE");
  if (Platform.OS !== "web") {
    return withNativeMerchantSession(signal, (bearer, origin) =>
      getStoreOperationalAvailability(origin, storeId, bearer, signal), actorId);
  }
  const { document } = await requestMerchantOwnerDocument({
    query: new URLSearchParams({ availability: storeId }), actorId, method: "GET", signal,
    byteLimit: availabilityByteLimit,
  });
  if (Object.keys(document).length !== 1 || !Object.hasOwn(document, "availability")) {
    throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  }
  return parseStoreOperationalAvailability(document.availability, storeId);
}

export async function saveMerchantAvailability(
  storeId: string, actorId: string, change: StoreOperationalChange, signal: AbortSignal,
): Promise<void> {
  if (!isPublicId(storeId)) {
    throw new DshPublicError(400, "INVALID_OPERATIONAL_CHANGE");
  }
  if (!isIdentityActorId(actorId)) throw new DshPublicError(403, "MERCHANT_CONTEXT_CHANGED");
  const command = prepareStoreOperationalChange(change);
  signal.throwIfAborted();
  if (Platform.OS !== "web") {
    await withNativeMerchantSession(signal, (bearer, origin) =>
      updateStoreOperationalAvailability(origin, storeId, bearer, command, signal, actorId), actorId, true);
    return;
  }
  const { document } = await requestMerchantOwnerDocument({
    query: new URLSearchParams({ availability: storeId }), actorId, method: "PATCH", signal,
    change: command, byteLimit: availabilityByteLimit,
  });
  confirmStoreOperationalResult(document, storeId, command, actorId);
}
