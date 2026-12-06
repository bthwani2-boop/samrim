import { createBrowserMerchantRegistration, DshPublicError, isDshOperationId, isMerchantRegistrationRejection, type MerchantRegistrationOptions, type MerchantRegistrationReceipt, type MerchantRegistrationResult, type MerchantStoreRegistration, prepareMerchantStoreRegistration, readMerchantRegistrationOptions, readMerchantRegistrationReceipt, registerMerchantStore } from "@bthwani/dsh";
import { executeMerchantDshOperation } from "../access/admission-transport";
import type { MerchantSession } from "../access/entry-access";

export async function readMerchantStoreRegistrationOptions(actorId: string, signal: AbortSignal, session?: MerchantSession): Promise<MerchantRegistrationOptions> {
  if (!actorId) throw new DshPublicError(400, "INVALID_STORE_REGISTRATION");
  if (signal.aborted) throw new DshPublicError(0, "OWNER_RESPONSE_STALE");
  return (await executeMerchantDshOperation(actorId, signal, session, false, createBrowserMerchantRegistration,
    owner => owner.options(signal),
    (bearer, origin) => readMerchantRegistrationOptions(origin, bearer, signal))).value;
}
export async function createMerchantStore(actorId: string, input: MerchantStoreRegistration, signal: AbortSignal, session?: MerchantSession): Promise<MerchantRegistrationResult> {
  if (!actorId) throw new DshPublicError(400, "INVALID_STORE_REGISTRATION");
  const command = prepareMerchantStoreRegistration(input);
  if (signal.aborted) throw new DshPublicError(0, "OPERATION_RESULT_UNKNOWN");
  return (await executeMerchantDshOperation(actorId, signal, session, true, createBrowserMerchantRegistration,
    async owner => {
      try { return await owner.register(command, signal); }
      catch (error) {
        if (error instanceof DshPublicError && isMerchantRegistrationRejection(error.status, error.code)) throw error;
        throw new DshPublicError(error instanceof DshPublicError ? error.status : 0, "OPERATION_RESULT_UNKNOWN");
      }
    },
    (bearer, origin) => registerMerchantStore(origin, bearer, command, signal))).value;
}
export async function readMerchantStoreRegistrationReceipt(actorId: string, operationId: string, signal: AbortSignal, session?: MerchantSession): Promise<MerchantRegistrationReceipt> {
  if (!actorId || !isDshOperationId(operationId)) throw new DshPublicError(400, "INVALID_STORE_REGISTRATION");
  if (signal.aborted) throw new DshPublicError(0, "OWNER_RESPONSE_STALE");
  return (await executeMerchantDshOperation(actorId, signal, session, false, createBrowserMerchantRegistration,
    owner => owner.receipt(operationId, signal),
    (bearer, origin) => readMerchantRegistrationReceipt(origin, bearer, operationId, signal))).value;
}
