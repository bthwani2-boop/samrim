import { createBrowserStoreAvailability, DshPublicError, getStoreOperationalAvailability, isPublicId, prepareStoreOperationalChange, type StoreOperationalAvailability, type StoreOperationalChange, updateStoreOperationalAvailability } from "@bthwani/dsh";
import { isIdentityActorId } from "@bthwani/identity";
import { executeMerchantDshOperation } from "../access/admission-transport";
import type { MerchantSession } from "../access/entry-access";

function requireScope(storeId: string, actorId: string) {
  if (!isPublicId(storeId)) throw new DshPublicError(400, "STORE_ID_INVALID");
  if (!isIdentityActorId(actorId)) throw new DshPublicError(403, "MERCHANT_CONTEXT_CHANGED");
}

export async function readMerchantAvailability(storeId: string, signal: AbortSignal, actorId: string, session?: MerchantSession): Promise<StoreOperationalAvailability> {
  requireScope(storeId, actorId);
  signal.throwIfAborted();
  return (await executeMerchantDshOperation(actorId, signal, session, false, createBrowserStoreAvailability,
    owner => owner.read(storeId, signal),
    (bearer, origin) => getStoreOperationalAvailability(origin, storeId, bearer, signal))).value;
}

export async function saveMerchantAvailability(
  storeId: string, actorId: string, change: StoreOperationalChange, signal: AbortSignal, session?: MerchantSession,
): Promise<void> {
  requireScope(storeId, actorId);
  const command = prepareStoreOperationalChange(change);
  signal.throwIfAborted();
  await executeMerchantDshOperation(actorId, signal, session, true, createBrowserStoreAvailability,
    owner => owner.save(storeId, command, signal),
    (bearer, origin) => updateStoreOperationalAvailability(origin, storeId, bearer, command, signal, actorId));
}
