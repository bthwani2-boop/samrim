import { captureJsonArray, captureJsonRecord } from "@bthwani/http-json";
import { IdentityClientError } from "./owner-response.ts";

export const identityOperatorPermissions = Object.freeze([
  "operations", "merchant", "catalog", "marketing", "finance", "hr", "platform_policies",
] as const);
export type IdentityOperatorPermission = (typeof identityOperatorPermissions)[number];
export type OperatorPermissionRevision = Readonly<{
  permission: IdentityOperatorPermission;
  state: "ACTIVE" | "REVOKED";
  version: number;
}>;
export type OperatorPermissionChange = Readonly<{
  state: OperatorPermissionRevision["state"];
  expectedVersion: number;
  operationId: string;
  reason: string;
}>;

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
  const record = captureJsonRecord(value, ["state", "expectedVersion", "operationId", "reason"]);
  if (!record) return null;
  const { state, expectedVersion, operationId, reason } = record;
  if ((state !== "ACTIVE" && state !== "REVOKED") ||
      typeof expectedVersion !== "number" || !canChangeOperatorPermissionRevision(state, expectedVersion) ||
      typeof operationId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/.test(operationId) ||
      typeof reason !== "string" || normalizeOperatorPermissionReason(reason) !== reason) return null;
  return Object.freeze({ state, expectedVersion, operationId, reason });
}

export function parseOperatorPermissionChange(body: unknown,targetActorId:string,permission:IdentityOperatorPermission,input:OperatorPermissionChange):OperatorPermissionRevision {
  const record = captureJsonRecord(body, ["targetActorId", "permission", "state", "version"]);
  if (!record ||
      record.targetActorId !== targetActorId || record.permission !== permission ||
      record.state !== input.state || record.version !== input.expectedVersion + 1) {
    throw new IdentityClientError(502, "OPERATION_RESULT_UNKNOWN");
  }
  return Object.freeze({ permission, state: input.state, version: input.expectedVersion + 1 });
}

export function parseOperatorPermissionReview(body: unknown, targetActorId: string): readonly OperatorPermissionRevision[] {
  const envelope = captureJsonRecord(body, ["targetActorId", "permissions"]);
  const permissions = captureJsonArray(envelope?.permissions, identityOperatorPermissions.length);
  if (!envelope || envelope.targetActorId !== targetActorId || !permissions) {
    throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
  }
  const seen = new Set<IdentityOperatorPermission>();
  const revisions: OperatorPermissionRevision[] = [];
  for (const row of permissions) {
    const record = captureJsonRecord(row, ["permission", "state", "version"]);
    const permission = identityOperatorPermissions.find(item => item === record?.permission);
    if (!record || !permission || seen.has(permission) ||
        (record.state !== "ACTIVE" && record.state !== "REVOKED") ||
        typeof record.version !== "number" || !validPermissionRevision(record.state, record.version)) {
      throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
    }
    seen.add(permission);
    revisions.push(Object.freeze({ permission, state: record.state, version: record.version }));
  }
  // Membership and order are part of the admitted evidence, not mutable UI state.
  return Object.freeze(revisions);
}
