import { captureJsonRecord } from "@bthwani/http-json";
import { identityOperations } from "./generated/identity-operations.ts";
import { isIdentityActorId, isOperatorActorId } from "./identity-evidence.ts";
import { canonicalOperatorPermissionCommand, type IdentityOperatorPermission, identityOperatorPermissions, type OperatorPermissionChange, type OperatorPermissionRevision, parseOperatorPermissionChange, parseOperatorPermissionReview } from "./operator-permission-evidence.ts";
import { IdentityClientError } from "./owner-response.ts";
import { isIdentityPermissionDenied } from "./sessions.ts";
import { ownerRequest } from "./transport.ts";

/** Identity independently verifies the original Operator and records each command once. */
export async function changeOriginalOperatorPermission(
  baseUrl: string, bearer: string, targetActorId: string, permission: IdentityOperatorPermission,
  command: OperatorPermissionChange, signal?: AbortSignal,
): Promise<OperatorPermissionRevision> {
  const input = canonicalOperatorPermissionCommand(command);
  if (!input || !isOperatorActorId(targetActorId) || !identityOperatorPermissions.includes(permission)) {
    throw new IdentityClientError(400, "INVALID_REQUEST");
  }
  const operation = identityOperations.manageOriginalOperatorPermission;
  const path = operation.path.replace("{actorId}", targetActorId).replace("{permission}", permission);
  const body = await ownerRequest(baseUrl, path, bearer, operation.method, 200, signal, input);
  return parseOperatorPermissionChange(body,targetActorId,permission,input);
}

/** Identity checks the current original Operator before reading the requested actor. */
export async function reviewOriginalOperatorPermissions(
  baseUrl: string, bearer: string, targetActorId: string, signal?: AbortSignal,
): Promise<readonly OperatorPermissionRevision[]> {
  if (!isOperatorActorId(targetActorId)) throw new IdentityClientError(400, "INVALID_REQUEST");
  const operation = identityOperations.reviewOriginalOperatorPermissions;
  const body = await ownerRequest(baseUrl, operation.path.replace("{actorId}", targetActorId),
    bearer, operation.method, 200, signal);
  return parseOperatorPermissionReview(body,targetActorId);
}

/** Read one effective grant bound to the previously verified principal.
 * Only Identity's definitive FORBIDDEN receipt means an absent grant. */
export async function readEffectiveOperatorPermission(
  baseUrl: string, bearer: string, actorId: string, permission: IdentityOperatorPermission,
  signal?: AbortSignal,
): Promise<boolean> {
  if (!isIdentityActorId(actorId) || !identityOperatorPermissions.includes(permission)) {
    throw new IdentityClientError(400, "INVALID_REQUEST");
  }
  const operation = identityOperations.getEffectiveOperatorPermission;
  let body: unknown;
  try {
    body = await ownerRequest(baseUrl, operation.path.replace("{permission}", permission),
      bearer, operation.method, 200, signal);
  } catch (error) {
    if (isIdentityPermissionDenied(error)) return false;
    throw error;
  }
  const receipt = captureJsonRecord(body, ["actorId", "permission"]);
  if (!receipt ||
      receipt.actorId !== actorId || receipt.permission !== permission) {
    throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
  }
  return true;
}
