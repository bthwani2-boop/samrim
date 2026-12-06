import { createBrowserMerchantRegistration, DshPublicError, isDshOperationId, isMerchantRegistrationRejection, type MerchantRegistrationOptions, type MerchantRegistrationReceipt, type MerchantRegistrationResult, type MerchantStoreRegistration, prepareMerchantStoreRegistration, readMerchantRegistrationOptions, readMerchantRegistrationReceipt, registerMerchantStore } from "@bthwani/dsh";
import { Platform } from "react-native";
import { withNativeMerchantSession } from "../access/admission-transport";
import { merchantBrowserOrigins } from "../access/browser-owner-configuration.ts";
import { type MerchantSession, requireMerchantBrowserSession } from "../access/entry-access";

export async function readMerchantStoreRegistrationOptions(actorId: string, signal: AbortSignal, session?: MerchantSession): Promise<MerchantRegistrationOptions> {
  if (!actorId) throw new DshPublicError(400, "INVALID_STORE_REGISTRATION");
  if (signal.aborted) throw new DshPublicError(0, "OWNER_RESPONSE_STALE");
  if (Platform.OS !== "web") return withNativeMerchantSession("dsh", signal, (bearer, origin) =>
    readMerchantRegistrationOptions(origin, bearer, signal), actorId);
  const { identity, dsh } = merchantBrowserOrigins();
  return (await createBrowserMerchantRegistration(identity, dsh, requireMerchantBrowserSession(actorId, session)).options(signal)).value;
}
export async function createMerchantStore(actorId: string, input: MerchantStoreRegistration, signal: AbortSignal, session?: MerchantSession): Promise<MerchantRegistrationResult> {
  if (!actorId) throw new DshPublicError(400, "INVALID_STORE_REGISTRATION");
  const command = prepareMerchantStoreRegistration(input);
  if (signal.aborted) throw new DshPublicError(0, "OPERATION_RESULT_UNKNOWN");
  if (Platform.OS !== "web") return withNativeMerchantSession("dsh", signal, (bearer, origin) =>
    registerMerchantStore(origin, bearer, command, signal), actorId, true);
  try {
    const { identity, dsh } = merchantBrowserOrigins();
    return (await createBrowserMerchantRegistration(identity, dsh, requireMerchantBrowserSession(actorId, session)).register(command, signal)).value;
  } catch (error) {
    if (error instanceof DshPublicError && isMerchantRegistrationRejection(error.status, error.code)) throw error;
    throw new DshPublicError(error instanceof DshPublicError ? error.status : 0, "OPERATION_RESULT_UNKNOWN");
  }
}
export async function readMerchantStoreRegistrationReceipt(actorId: string, operationId: string, signal: AbortSignal, session?: MerchantSession): Promise<MerchantRegistrationReceipt> {
  if (!actorId || !isDshOperationId(operationId)) throw new DshPublicError(400, "INVALID_STORE_REGISTRATION");
  if (signal.aborted) throw new DshPublicError(0, "OWNER_RESPONSE_STALE");
  if (Platform.OS !== "web") return withNativeMerchantSession("dsh", signal, (bearer, origin) =>
    readMerchantRegistrationReceipt(origin, bearer, operationId, signal), actorId);
  const { identity, dsh } = merchantBrowserOrigins();
  return (await createBrowserMerchantRegistration(identity, dsh, requireMerchantBrowserSession(actorId, session)).receipt(operationId, signal)).value;
}
