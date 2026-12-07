import { captureJsonRecord } from "@bthwani/http-json";
import { canonicalOperatorPermissionCommand, type IdentityOperatorPermission, identityOperatorPermissions, isOperatorActorId, type OperatorPermissionChange } from "@bthwani/identity";
import { createPendingCommandRecovery } from "../command-recovery/pending-command.ts";

export type PermissionAttempt = OperatorPermissionChange & { permission: IdentityOperatorPermission };

function capturePermissionAttempt(value: unknown): PermissionAttempt {
  const record = captureJsonRecord(value, ["permission", "state", "expectedVersion", "operationId", "reason"]);
  if (!record) throw new Error("INVALID_PERMISSION_RECOVERY");
  const { permission, ...command } = record;
  const scope = identityOperatorPermissions.find(item => item === permission);
  const input = canonicalOperatorPermissionCommand(command);
  if (!scope || !input) throw new Error("INVALID_PERMISSION_RECOVERY");
  return Object.freeze({ permission: scope, ...input });
}

export function operatorPermissionRecovery(originalActorId: string, targetActorId: string) {
  if (!isOperatorActorId(originalActorId) || !isOperatorActorId(targetActorId) || originalActorId === targetActorId) {
    throw new Error("INVALID_PERMISSION_RECOVERY_SCOPE");
  }
  return createPendingCommandRecovery("bthwani:operator-permission:pending:" + JSON.stringify([originalActorId, targetActorId]), capturePermissionAttempt);
}
