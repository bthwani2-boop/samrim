import { createBrowserStoreAvailability, DshPublicError, getStoreOperationalAvailability, isPublicId, prepareStoreOperationalChange, type StoreOperationalAvailability, type StoreOperationalChange, updateStoreOperationalAvailability } from "@bthwani/dsh";
import { isIdentityActorId } from "@bthwani/identity";
import { Platform } from "react-native";
import { withNativeMerchantSession } from "../access/admission-transport";
import { merchantBrowserOrigins } from "../access/browser-owner-configuration.ts";
import { type MerchantSession, requireMerchantBrowserSession } from "../access/entry-access";

function requireScope(storeId: string, actorId: string) {
  if (!isPublicId(storeId)) throw new DshPublicError(400, "STORE_ID_INVALID");
  if (!isIdentityActorId(actorId)) throw new DshPublicError(403, "MERCHANT_CONTEXT_CHANGED");
}

export async function readMerchantAvailability(storeId: string, signal: AbortSignal, actorId: string, session?: MerchantSession): Promise<StoreOperationalAvailability> {
  requireScope(storeId, actorId);
  signal.throwIfAborted();
  if (Platform.OS !== "web") {
    return withNativeMerchantSession("dsh", signal, (bearer, origin) =>
      getStoreOperationalAvailability(origin, storeId, bearer, signal), actorId);
  }
  const { identity, dsh } = merchantBrowserOrigins();
  return (await createBrowserStoreAvailability(identity, dsh, requireMerchantBrowserSession(actorId, session)).read(storeId, signal)).value;
}

export async function saveMerchantAvailability(
  storeId: string, actorId: string, change: StoreOperationalChange, signal: AbortSignal, session?: MerchantSession,
): Promise<void> {
  requireScope(storeId, actorId);
  const command = prepareStoreOperationalChange(change);
  signal.throwIfAborted();
  if (Platform.OS !== "web") {
    await withNativeMerchantSession("dsh", signal, (bearer, origin) =>
      updateStoreOperationalAvailability(origin, storeId, bearer, command, signal, actorId), actorId, true);
    return;
  }
  const { identity, dsh } = merchantBrowserOrigins();
  await createBrowserStoreAvailability(identity, dsh, requireMerchantBrowserSession(actorId, session)).save(storeId, command, signal);
}
