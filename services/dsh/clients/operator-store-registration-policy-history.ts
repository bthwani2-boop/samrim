import { captureJsonArray, captureJsonRecord } from "@bthwani/http-json";
import { isIdentityActorId, isIdentityCredential } from "@bthwani/identity";
import { dshOperations } from "./generated/dsh-operations.ts";
import { DshPublicError } from "./owner-error.ts";
import { isPolicyReason } from "./policy-reason.ts";
import { privateOwnerRequest } from "./private-owner-request.ts";
import { isRegistrationRevision, isRegistrationTermsVersion, isRegistrationTimestamp } from "./registration-policy-evidence.ts";
import { isStoreRelation, type StoreRelation } from "./store-relation.ts";
import { isDshInt64VersionCursor, isPublicId, trimOwnerWhitespace } from "./wire-values.ts";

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
  relation: StoreRelation;
  entries: OperatorStoreRegistrationPolicyHistoryEntry[];
  nextBeforeVersion?: string;
};

const entryKeys = ["version", "enabled", "termsVersion", "changedByActor", "changeReason", "updatedAt"];
const maxOwnerVersion = 9223372036854775807n;
const pageLimit = 50;

function validLimit(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= pageLimit;
}


function historyEntry(input: unknown): OperatorStoreRegistrationPolicyHistoryEntry | undefined {
  const value = captureJsonRecord(input, entryKeys);
  if (!value || typeof value.enabled !== "boolean" || !isRegistrationRevision(value.version, value.enabled) ||
    !isRegistrationTermsVersion(value.termsVersion) || !isIdentityActorId(value.changedByActor) ||
    !isPolicyReason(value.changeReason, true) || trimOwnerWhitespace(value.changeReason) !== value.changeReason ||
    !isRegistrationTimestamp(value.updatedAt)) return undefined;
  return {version:value.version,enabled:value.enabled,termsVersion:value.termsVersion,changedByActor:value.changedByActor,changeReason:value.changeReason,updatedAt:value.updatedAt};
}
function historyPage(input: unknown, cityId: string, relation: StoreRelation, limit: number, beforeVersion?: string): OperatorStoreRegistrationPolicyHistoryPage | undefined {
  if (!isPublicId(cityId) || !isStoreRelation(relation) ||
    !validLimit(limit) || (beforeVersion !== undefined && !isDshInt64VersionCursor(beforeVersion))) return undefined;
  const value = captureJsonRecord(input, ["cityId", "relation", "entries"], ["nextBeforeVersion"]);
  const rows = captureJsonArray(value?.entries, limit);
  if (!value || !rows || value.cityId !== cityId || value.relation !== relation) return undefined;
  let previous = beforeVersion === undefined ? maxOwnerVersion + 1n : BigInt(beforeVersion);
  const entries: OperatorStoreRegistrationPolicyHistoryEntry[] = [];
  for (const row of rows) {
    const entry=historyEntry(row);
    if (!entry || BigInt(entry.version) >= previous) return undefined;
    previous = BigInt(entry.version);
    entries.push(entry);
  }
  const next = value.nextBeforeVersion;
  if (next !== undefined && (entries.length !== limit || previous <= 1n || next !== String(previous))) return undefined;
  return {cityId,relation,entries,...(typeof next === "string" ? {nextBeforeVersion:next} : {})};
}
export function isStoreRegistrationPolicyHistoryPage(input: unknown, cityId: string, relation: StoreRelation, limit = 20, beforeVersion?: string): input is OperatorStoreRegistrationPolicyHistoryPage {
  return historyPage(input,cityId,relation,limit,beforeVersion) !== undefined;
}
export function prepareRegistrationPolicyHistory(cityId: string, relation: StoreRelation,
  limit = 20, beforeVersion?: string) {
  if (!isPublicId(cityId) || !isStoreRelation(relation) ||
      !validLimit(limit) || (beforeVersion !== undefined && !isDshInt64VersionCursor(beforeVersion))) {
    throw new DshPublicError(400, "INVALID_STORE_REGISTRATION");
  }
  const operation = "listOperatorStoreRegistrationPolicyHistory" as const;
  const root = dshOperations[operation].path.replace("{cityID}", cityId).replace("{relation}", relation);
  const query = new URLSearchParams({ limit: String(limit) });
  if (beforeVersion !== undefined) query.set("beforeVersion", beforeVersion);
  // Bound the full escaped row and the requested number of rows.
  return { operation, path: root + "?" + query.toString(), limit: 256 + 3072 * limit,
    admit(result: unknown, signal?: AbortSignal): OperatorStoreRegistrationPolicyHistoryPage {
      const page = signal?.aborted ? undefined : historyPage(result, cityId, relation, limit, beforeVersion);
      if (signal?.aborted || !page) throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
      return page;
    } };
}
export async function listOperatorStoreRegistrationPolicyHistory(
  origin: string, cityId: string, relation: StoreRelation, bearer: string,
  limit = 20, beforeVersion?: string, signal?: AbortSignal,
): Promise<OperatorStoreRegistrationPolicyHistoryPage> {
  const request = prepareRegistrationPolicyHistory(cityId, relation, limit, beforeVersion);
  if (!isIdentityCredential(bearer)) throw new DshPublicError(401, "UNAUTHENTICATED");
  return request.admit(await privateOwnerRequest(origin, request.path, bearer, "GET", undefined, signal, [200], request.limit), signal);
}
