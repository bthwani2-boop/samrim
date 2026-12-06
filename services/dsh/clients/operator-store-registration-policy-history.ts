import { isIdentityActorId, isIdentityCredential } from "@bthwani/identity";
import { DshPublicError, isDateTime, isPublicId, onlyKeys } from "./client-core.ts";
import { dshOperations } from "./generated/dsh-operations.ts";
import type { StoreRegistrationRelation } from "./operator-store-registration-policy.ts";
import { privateOwnerRequest } from "./private-owner-request.ts";

export type OperatorStoreRegistrationPolicyHistoryEntry = {
  version: number;
  enabled: boolean;
  termsVersion: string;
  changedByActor: string;
  changeReason: string;
  updatedAt: string;
};

export type OperatorStoreRegistrationPolicyHistoryPage = {
  cityId: string;
  relation: StoreRegistrationRelation;
  entries: OperatorStoreRegistrationPolicyHistoryEntry[];
  nextBeforeVersion?: string;
};

const entryKeys = ["version", "enabled", "termsVersion", "changedByActor", "changeReason", "updatedAt"];
const maxOwnerVersion = 9223372036854775807n;
const pageLimit = 50;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validLimit(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= pageLimit;
}

function validCursor(value: unknown): value is string {
  return typeof value === "string" && /^[1-9][0-9]{0,18}$/u.test(value) && BigInt(value) <= maxOwnerVersion;
}

// The immutable command stores the Go-trimmed reason, not the submitted text.
function validReason(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && [...value].length <= 300
    && !/^\p{White_Space}|\p{White_Space}$/u.test(value)
    && !/[\p{Cc}\p{Cs}]/u.test(value);
}

function validEntry(value: unknown): value is OperatorStoreRegistrationPolicyHistoryEntry {
  return record(value) && onlyKeys(value, entryKeys) && Object.keys(value).length === entryKeys.length
    && typeof value.version === "number" && Number.isSafeInteger(value.version) && value.version >= 1
    && typeof value.enabled === "boolean" && (!value.enabled || value.version < Number.MAX_SAFE_INTEGER)
    && typeof value.termsVersion === "string" && /^[a-z0-9._-]{3,80}$/u.test(value.termsVersion)
    && isIdentityActorId(value.changedByActor) && validReason(value.changeReason)
    && isDateTime(value.updatedAt);
}

export function isStoreRegistrationPolicyHistoryPage(
  value: unknown, cityId: string, relation: StoreRegistrationRelation, limit = 20, beforeVersion?: string,
): value is OperatorStoreRegistrationPolicyHistoryPage {
  if (!isPublicId(cityId) || (relation !== "DIRECT" && relation !== "MARKETPLACE")
    || !validLimit(limit) || (beforeVersion !== undefined && !validCursor(beforeVersion))
    || !record(value) || !onlyKeys(value, ["cityId", "relation", "entries", "nextBeforeVersion"])
    || value.cityId !== cityId || value.relation !== relation
    || !Array.isArray(value.entries) || value.entries.length > limit) return false;

  let previous = beforeVersion === undefined ? maxOwnerVersion + 1n : BigInt(beforeVersion);
  for (const entry of value.entries) {
    if (!validEntry(entry) || BigInt(entry.version) >= previous) return false;
    previous = BigInt(entry.version);
  }
  return value.nextBeforeVersion === undefined
    || (value.entries.length === limit && previous > 1n && value.nextBeforeVersion === String(previous));
}

export function prepareRegistrationPolicyHistory(cityId: string, relation: StoreRegistrationRelation,
  limit = 20, beforeVersion?: string) {
  if (!isPublicId(cityId) || (relation !== "DIRECT" && relation !== "MARKETPLACE") ||
      !validLimit(limit) || (beforeVersion !== undefined && !validCursor(beforeVersion))) {
    throw new DshPublicError(400, "INVALID_STORE_REGISTRATION");
  }
  const operation = "listOperatorStoreRegistrationPolicyHistory" as const;
  const root = dshOperations[operation].path.replace("{cityID}", cityId).replace("{relation}", relation);
  const query = new URLSearchParams({ limit: String(limit) });
  if (beforeVersion !== undefined) query.set("beforeVersion", beforeVersion);
  // Bound the full escaped row and the requested number of rows.
  return { operation, path: root + "?" + query.toString(), limit: 256 + 3072 * limit,
    admit(result: unknown, signal?: AbortSignal): OperatorStoreRegistrationPolicyHistoryPage {
      if (signal?.aborted || !isStoreRegistrationPolicyHistoryPage(result, cityId, relation, limit, beforeVersion)) {
        throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
      }
      return result;
    } };
}
export async function listOperatorStoreRegistrationPolicyHistory(
  origin: string, cityId: string, relation: StoreRegistrationRelation, bearer: string,
  limit = 20, beforeVersion?: string, signal?: AbortSignal,
): Promise<OperatorStoreRegistrationPolicyHistoryPage> {
  const request = prepareRegistrationPolicyHistory(cityId, relation, limit, beforeVersion);
  if (!isIdentityCredential(bearer)) throw new DshPublicError(401, "UNAUTHENTICATED");
  return request.admit(await privateOwnerRequest(origin, request.path, bearer, "GET", undefined, signal, [200], request.limit), signal);
}
