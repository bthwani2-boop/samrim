import { DshPublicError, isPublicId, prepareStoreOperationalChange } from "@bthwani/dsh";
import { IdentityClientError, isIdentityActorId } from "@bthwani/identity";
import { createPendingCommandRecovery } from "../command-recovery/pending-command.ts";

/** Store availability uses the existing browser command journal and owner capture. */
export function storePauseRecovery(actorId: string, storeId: string) {
  if (!isIdentityActorId(actorId) || !isPublicId(storeId)) throw new Error("INVALID_STORE_PAUSE_SCOPE");
  return createPendingCommandRecovery("bthwani:store-pause:pending:" + JSON.stringify([actorId, storeId]), prepareStoreOperationalChange);
}

/** Only an exact admitted refusal can settle a first attempt. A refusal
 * during recovery never establishes that an earlier mutation had no effect. */
export function storePauseRefusal(error: unknown): "rejected" | "denied" | "conflict" | "unknown" {
  if (!(error instanceof DshPublicError || error instanceof IdentityClientError)) return "unknown";
  const { status, code } = error;
  if (status === 400 && code === "INVALID_OPERATIONAL_CHANGE") return "rejected";
  if ((status === 401 && ["UNAUTHENTICATED", "UNAUTHORIZED"].includes(code)) ||
      (status === 403 && ["FORBIDDEN", "STORE_OPERATION_FORBIDDEN"].includes(code))) return "denied";
  if ((status === 404 && code === "STORE_NOT_FOUND") ||
      (status === 409 && ["STORE_AVAILABILITY_VERSION_CONFLICT", "OPERATIONAL_POLICY_VERSION_CONFLICT"].includes(code))) return "conflict";
  return "unknown";
}
