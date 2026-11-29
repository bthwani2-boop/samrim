import { DshPublicError, isDateTime } from "./client-core.ts";
import { dshOperations } from "./generated/dsh-operations.ts";
import { privateOwnerRequest } from "./private-owner-request.ts";

export type StoreRegistrationRelation = "MARKETPLACE" | "DIRECT";
export type OperatorStoreRegistrationPolicy = {
  cityId: string;
  relation: StoreRegistrationRelation;
  version: number;
  enabled: boolean;
  termsVersion?: string;
  termsText?: string;
  changedByActor?: string;
  changeReason?: string;
  updatedAt?: string;
};
export type OperatorStoreRegistrationChange = {
  operationId: string;
  expectedVersion: number;
  enabled: boolean;
  termsVersion: string;
  termsText: string;
  reason: string;
};
export type OperatorStoreRegistrationResult = {
  policy: OperatorStoreRegistrationPolicy;
  replay: boolean;
};

const publicId = /^[a-z0-9-]{1,64}$/;
const operationId = /^[A-Za-z0-9._-]{8,128}$/;
const termsVersionRule = /^[a-z0-9._-]{3,80}$/;
const basePolicyKeys = ["cityId", "relation", "version", "enabled"];
const fullPolicyKeys = ["termsVersion", "termsText", "changedByActor", "updatedAt"];
const changeKeys = ["operationId", "expectedVersion", "enabled", "termsVersion", "termsText", "reason"];

// Capture only own enumerable JSON data properties. Do not invoke accessors,
// inherit fields or allow a custom serializer to change an admitted command.
function dataRecord(value: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> | null {
  try {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
    const fields = Object.getOwnPropertyDescriptors(value);
    const result: Record<string, unknown> = {};
    for (const key of Reflect.ownKeys(fields)) {
      if (typeof key !== "string" || (!required.includes(key) && !optional.includes(key))) return null;
      const field = fields[key];
      if (!field?.enumerable || !Object.hasOwn(field, "value")) return null;
      result[key] = field.value;
    }
    return required.every(key => Object.hasOwn(result, key)) ? result : null;
  } catch { return null; }
}
function validCity(city: unknown): city is string {
  return typeof city === "string" && publicId.test(city);
}
function validRelation(relation: unknown): relation is StoreRegistrationRelation {
  return relation === "MARKETPLACE" || relation === "DIRECT";
}
function version(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

// Go strings.TrimSpace and ECMAScript trim differ (notably NEL and BOM).
function ownerTrim(value: string): string {
  return value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
}
function boundedText(value: unknown, limit: number): value is string {
  return typeof value === "string" && !/\p{Cs}/u.test(value)
    && ownerTrim(value).length > 0 && [...value].length <= limit;
}
function validTerms(value: unknown): value is string {
  return boundedText(value, 4000) && !value.includes("\u0000");
}
function validReason(value: unknown): value is string {
  return boundedText(value, 300) && !/\p{Cc}/u.test(ownerTrim(value));
}
export function isStoreRegistrationPolicyActor(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && ownerTrim(value) === value
    && !/[\p{Cc}\p{Cs}]/u.test(value) && new TextEncoder().encode(value).length <= 128;
}

function policySnapshot(value: unknown): OperatorStoreRegistrationPolicy | null {
  const p = dataRecord(value, basePolicyKeys, [...fullPolicyKeys, "changeReason"]);
  if (!p || !validCity(p.cityId) || !validRelation(p.relation) ||
    !version(p.version) || typeof p.enabled !== "boolean") return null;
  const base = { cityId: p.cityId, relation: p.relation, version: p.version, enabled: p.enabled };
  if (p.version === 0) return p.enabled === false && Object.keys(p).length === basePolicyKeys.length ? base : null;
  if (typeof p.termsVersion !== "string" || !termsVersionRule.test(p.termsVersion) ||
    !validTerms(p.termsText) || !isStoreRegistrationPolicyActor(p.changedByActor) ||
    !isDateTime(p.updatedAt) || (Object.hasOwn(p, "changeReason") && !validReason(p.changeReason))) return null;
  // Retained policies may omit an old audit reason. They are readable, but
  // cannot confirm a new command.
  return { ...base, termsVersion: p.termsVersion, termsText: p.termsText,
    changedByActor: p.changedByActor, updatedAt: p.updatedAt,
    ...(typeof p.changeReason === "string" ? { changeReason: p.changeReason } : {}) };
}

function scopedPolicy(value: unknown, cityId: string, relation: StoreRegistrationRelation): OperatorStoreRegistrationPolicy | null {
  const policy = policySnapshot(value);
  return policy && policy.cityId === cityId && policy.relation === relation ? policy : null;
}

export function isOperatorStoreRegistrationPolicy(
  value: unknown, cityId: string, relation: StoreRegistrationRelation,
): value is OperatorStoreRegistrationPolicy {
  return scopedPolicy(value, cityId, relation) !== null;
}

function commandSnapshot(value: unknown): Readonly<OperatorStoreRegistrationChange> | null {
  const c = dataRecord(value, changeKeys);
  if (!c || typeof c.operationId !== "string" || !operationId.test(c.operationId) ||
    !version(c.expectedVersion) || c.expectedVersion >= Number.MAX_SAFE_INTEGER ||
    typeof c.enabled !== "boolean" || typeof c.termsVersion !== "string" || !termsVersionRule.test(c.termsVersion) ||
    !validTerms(c.termsText) || !validReason(c.reason)) return null;
  // Preserve the exact wire text. The DSH owner normalizes it for the
  // committed receipt and immutable operation fingerprint.
  return Object.freeze({ operationId: c.operationId, expectedVersion: c.expectedVersion, enabled: c.enabled,
    termsVersion: c.termsVersion, termsText: c.termsText, reason: c.reason });
}

export function validOperatorStoreRegistrationChange(value: unknown): value is OperatorStoreRegistrationChange {
  return commandSnapshot(value) !== null;
}

export function prepareOperatorStoreRegistrationChange(value: unknown): Readonly<OperatorStoreRegistrationChange> {
  const command = commandSnapshot(value);
  if (!command) throw new DshPublicError(400, "INVALID_STORE_REGISTRATION");
  return command;
}

function matchesCommand(policy: OperatorStoreRegistrationPolicy, command: Readonly<OperatorStoreRegistrationChange>, actorId?: string): boolean {
  return (actorId === undefined || policy.changedByActor === actorId)
    && policy.version === command.expectedVersion + 1 && policy.enabled === command.enabled
    && policy.termsVersion === command.termsVersion
    && policy.termsText === ownerTrim(command.termsText)
    && policy.changeReason === ownerTrim(command.reason);
}

/** The SDK and browser reconcile against the same normalized owner receipt. */
export function matchesOperatorStoreRegistrationChange(
  value: OperatorStoreRegistrationPolicy, change: OperatorStoreRegistrationChange,
  actorId?: string,
): boolean {
  const policy = policySnapshot(value);
  const command = commandSnapshot(change);
  return !!policy && !!command && matchesCommand(policy, command, actorId);
}

function scopedPath(cityId: string, relation: StoreRegistrationRelation, path: string, bearer: string): string {
  if (!validCity(cityId) || !validRelation(relation)) throw new DshPublicError(400, "INVALID_STORE_REGISTRATION");
  if (typeof bearer !== "string" || !/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(bearer)) {
    throw new DshPublicError(401, "UNAUTHENTICATED");
  }
  return path.replace("{cityID}", cityId).replace("{relation}", relation);
}

export async function getOperatorStoreRegistrationPolicy(
  origin: string, cityId: string, relation: StoreRegistrationRelation, bearer: string,
  signal?: AbortSignal,
): Promise<OperatorStoreRegistrationPolicy> {
  const path = scopedPath(cityId, relation, dshOperations.getOperatorStoreRegistrationPolicy.path, bearer);
  const body = await privateOwnerRequest(origin, path, bearer, "GET", undefined, signal);
  const policy = scopedPolicy(body, cityId, relation);
  if (!policy) throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  return policy;
}

/** An ambiguous PATCH outcome must retain its operationId and payload. */
export async function changeOperatorStoreRegistrationPolicy(
  origin: string, cityId: string, relation: StoreRegistrationRelation, bearer: string,
  change: OperatorStoreRegistrationChange, signal?: AbortSignal,
): Promise<OperatorStoreRegistrationResult> {
  const path = scopedPath(cityId, relation, dshOperations.changeOperatorStoreRegistrationPolicy.path, bearer);
  const command = prepareOperatorStoreRegistrationChange(change);
  const body = await privateOwnerRequest(origin, path, bearer, "PATCH", command, signal);
  const receipt = dataRecord(body, ["policy", "replay"]);
  const policy = receipt && scopedPolicy(receipt.policy, cityId, relation);
  if (!receipt || typeof receipt.replay !== "boolean" || !policy || !matchesCommand(policy, command)) {
    throw new DshPublicError(502, "OPERATION_RESULT_UNKNOWN");
  }
  return { policy, replay: receipt.replay };
}
