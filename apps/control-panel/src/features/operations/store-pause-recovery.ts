import { isPublicId, prepareStoreOperationalChange } from "@bthwani/dsh";
import { isIdentityActorId } from "@bthwani/identity";
import { createPendingCommandRecovery } from "../command-recovery/pending-command.ts";

/** Store availability uses the existing browser command journal and owner capture. */
export function storePauseRecovery(actorId: string, storeId: string) {
  if (!isIdentityActorId(actorId) || !isPublicId(storeId)) throw new Error("INVALID_STORE_PAUSE_SCOPE");
  return createPendingCommandRecovery("bthwani:store-pause:pending:" + JSON.stringify([actorId, storeId]), prepareStoreOperationalChange);
}
