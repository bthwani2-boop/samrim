import { exactJsonKeys } from "@bthwani/http-json";
import { identityOperations } from "./generated/identity-operations.ts";
import { isIdentityActorId, isOperatorActorId } from "./identity-evidence.ts";
import { IdentityClientError } from "./owner-response.ts";
import { isIdentityPermissionDenied } from "./sessions.ts";
import { ownerRequest } from "./transport.ts";
import type { IdentityOperatorPermission, OperatorPermissionChange, OperatorPermissionRevision } from "./types.ts";
import { identityOperatorPermissions } from "./types.ts";

/** Match the Identity Go owner: Unicode scalar count and Unicode White_Space,
 * not ECMAScript trim (which differs for NEL and BOM). Never replace malformed
 * UTF-16 or remove forbidden characters from an audit reason. */
export function normalizeOperatorPermissionReason(value: unknown): string | undefined {
  if (typeof value !== "string" || value.includes("\0") || /[\r\n\uD800-\uDFFF]/u.test(value)) return undefined;
  const whitespace = /\p{White_Space}/u;
  let start = 0;
  let end = value.length;
  while (start < end && whitespace.test(value.charAt(start))) start++;
  while (end > start && whitespace.test(value.charAt(end - 1))) end--;

  // A valid Unicode scalar uses at most two UTF-16 code units.
  if (end - start < 10 || end - start > 1000) return undefined;
  const reason = value.slice(start, end);
  const length = Array.from(reason).length;
  return length >= 10 && length <= 500 ? reason : undefined;
}

/** An active grant must retain one exact JSON-number successor for revocation. */
function validPermissionRevision(state: unknown, version: number): boolean {
  return Number.isSafeInteger(version) && version >= 1 &&
    (state === "REVOKED" || state === "ACTIVE" && version < Number.MAX_SAFE_INTEGER);
}

export function canChangeOperatorPermissionRevision(state: unknown, expectedVersion: number): boolean {
  return Number.isSafeInteger(expectedVersion) && expectedVersion >= 0 &&
    expectedVersion < Number.MAX_SAFE_INTEGER && validPermissionRevision(state, expectedVersion + 1);
}

export function canonicalOperatorPermissionCommand(value: unknown): OperatorPermissionChange | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!exactJsonKeys(record, ["state", "expectedVersion", "operationId", "reason"])) return null;
  const { state, expectedVersion, operationId, reason } = record;
  if ((state !== "ACTIVE" && state !== "REVOKED") ||
      typeof expectedVersion !== "number" || !canChangeOperatorPermissionRevision(state, expectedVersion) ||
      typeof operationId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/.test(operationId) ||
      typeof reason !== "string" || normalizeOperatorPermissionReason(reason) !== reason) return null;
  return { state, expectedVersion, operationId, reason };
}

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

export function parseOperatorPermissionChange(body: unknown,targetActorId:string,permission:IdentityOperatorPermission,input:OperatorPermissionChange):OperatorPermissionRevision {
  const record = body as Record<string, unknown> | null;
  if (!record || typeof record !== "object" || Array.isArray(record) ||
      !exactJsonKeys(record, ["targetActorId", "permission", "state", "version"]) ||
      record.targetActorId !== targetActorId || record.permission !== permission ||
      record.state !== input.state || record.version !== input.expectedVersion + 1) {
    throw new IdentityClientError(502, "OPERATION_RESULT_UNKNOWN");
  }
  return { permission, state: input.state, version: input.expectedVersion + 1 };
}

/** Identity checks the current original Operator before reading the requested actor. */
export async function reviewOriginalOperatorPermissions(
  baseUrl: string, bearer: string, targetActorId: string, signal?: AbortSignal,
): Promise<OperatorPermissionRevision[]> {
  if (!isOperatorActorId(targetActorId)) throw new IdentityClientError(400, "INVALID_REQUEST");
  const operation = identityOperations.reviewOriginalOperatorPermissions;
  const body = await ownerRequest(baseUrl, operation.path.replace("{actorId}", targetActorId),
    bearer, operation.method, 200, signal);
  return parseOperatorPermissionReview(body,targetActorId);
}

export function parseOperatorPermissionReview(body:unknown,targetActorId:string):OperatorPermissionRevision[] {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
  }
  const envelope = body as Record<string, unknown>;
  if (!exactJsonKeys(envelope, ["targetActorId", "permissions"]) || envelope.targetActorId !== targetActorId ||
      !Array.isArray(envelope.permissions) || envelope.permissions.length > identityOperatorPermissions.length) {
    throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
  }
  const seen = new Set<IdentityOperatorPermission>();
  return envelope.permissions.map((row: unknown) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
    }
    const record = row as Record<string, unknown>;
    const permission = identityOperatorPermissions.find(item => item === record.permission);
    if (!exactJsonKeys(record, ["permission", "state", "version"]) || !permission || seen.has(permission) ||
        (record.state !== "ACTIVE" && record.state !== "REVOKED") ||
        typeof record.version !== "number" || !validPermissionRevision(record.state, record.version)) {
      throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
    }
    seen.add(permission);
    return { permission, state: record.state, version: record.version };
  });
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
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
  }
  const receipt = body as Record<string, unknown>;
  if (!exactJsonKeys(receipt, ["actorId", "permission"]) ||
      receipt.actorId !== actorId || receipt.permission !== permission) {
    throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
  }
  return true;
}
