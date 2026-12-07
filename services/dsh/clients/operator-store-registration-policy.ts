import { captureJsonRecord } from "@bthwani/http-json";
import { isIdentityActorId, isIdentityCredential } from "@bthwani/identity";
import { dshOperations } from "./generated/dsh-operations.ts";
import { DshPublicError } from "./owner-error.ts";
import { isPolicyReason } from "./policy-reason.ts";
import { privateOwnerRequest } from "./private-owner-request.ts";
import { isRegistrationRevision, isRegistrationTermsText, isRegistrationTermsVersion, isRegistrationTimestamp } from "./registration-policy-evidence.ts";
import { isStoreRelation, type StoreRelation } from "./store-relation.ts";
import { isDshOperationId, isPublicId, trimOwnerWhitespace } from "./wire-values.ts";

export type OperatorStoreRegistrationPolicy = {
  cityId: string;
  relation: StoreRelation;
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

const basePolicyKeys = ["cityId", "relation", "version", "enabled"];
const fullPolicyKeys = ["termsVersion", "termsText", "changedByActor", "updatedAt"];
const changeKeys = ["operationId", "expectedVersion", "enabled", "termsVersion", "termsText", "reason"];

function policySnapshot(value: unknown): OperatorStoreRegistrationPolicy | null {
  const p = captureJsonRecord(value, basePolicyKeys, [...fullPolicyKeys, "changeReason"]);
  if (!p || !isPublicId(p.cityId) || !isStoreRelation(p.relation) ||
    typeof p.enabled !== "boolean" || (p.version !== 0 && !isRegistrationRevision(p.version, p.enabled))) return null;
  const base = { cityId: p.cityId, relation: p.relation, version: p.version, enabled: p.enabled };
  if (p.version === 0) return p.enabled === false && Object.keys(p).length === basePolicyKeys.length ? base : null;
  if (!isRegistrationTermsVersion(p.termsVersion) ||
    !isRegistrationTermsText(p.termsText) || !isIdentityActorId(p.changedByActor) ||
    !isRegistrationTimestamp(p.updatedAt) || (Object.hasOwn(p, "changeReason") && !isPolicyReason(p.changeReason, true))) return null;
  // Retained policies may omit an old audit reason. They are readable, but
  // cannot confirm a new command.
  return { ...base, termsVersion: p.termsVersion, termsText: p.termsText,
    changedByActor: p.changedByActor, updatedAt: p.updatedAt,
    ...(typeof p.changeReason === "string" ? { changeReason: p.changeReason } : {}) };
}

function scopedPolicy(value: unknown, cityId: string, relation: StoreRelation): OperatorStoreRegistrationPolicy | null {
  const policy = policySnapshot(value);
  return policy && policy.cityId === cityId && policy.relation === relation ? policy : null;
}

export function isOperatorStoreRegistrationPolicy(
  value: unknown, cityId: string, relation: StoreRelation,
): value is OperatorStoreRegistrationPolicy {
  return scopedPolicy(value, cityId, relation) !== null;
}

function commandSnapshot(value: unknown): Readonly<OperatorStoreRegistrationChange> | null {
  const c = captureJsonRecord(value, changeKeys);
  if (!c || !isDshOperationId(c.operationId) ||
    typeof c.expectedVersion !== "number" || !Number.isSafeInteger(c.expectedVersion) || c.expectedVersion < 0 ||
    typeof c.enabled !== "boolean" || !isRegistrationRevision(c.expectedVersion + 1, c.enabled) || !isRegistrationTermsVersion(c.termsVersion) ||
    !isRegistrationTermsText(c.termsText) || !isPolicyReason(c.reason, true)) return null;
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
    && policy.termsText === trimOwnerWhitespace(command.termsText)
    && policy.changeReason === trimOwnerWhitespace(command.reason);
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

function scopedPath(cityId: string, relation: StoreRelation, path: string): string {
  if (!isPublicId(cityId) || !isStoreRelation(relation)) throw new DshPublicError(400, "INVALID_STORE_REGISTRATION");
  return path.replace("{cityID}", cityId).replace("{relation}", relation);
}

export function prepareRegistrationPolicyRead(cityId: string, relation: StoreRelation) {
  const operation = "getOperatorStoreRegistrationPolicy" as const;
  return { operation, path: scopedPath(cityId, relation, dshOperations[operation].path), change: undefined,
    admit(body: unknown): OperatorStoreRegistrationPolicy {
      const policy = scopedPolicy(body, cityId, relation);
      if (!policy) throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
      return policy;
    } };
}
export function prepareRegistrationPolicyWrite(cityId: string, relation: StoreRelation,
  change: OperatorStoreRegistrationChange, actorId?: string) {
  const operation = "changeOperatorStoreRegistrationPolicy" as const;
  const path = scopedPath(cityId, relation, dshOperations[operation].path);
  const command = prepareOperatorStoreRegistrationChange(change);
  return { operation, path, change: command, admit(body: unknown): OperatorStoreRegistrationResult {
    const receipt = captureJsonRecord(body, ["policy", "replay"]);
    const policy = receipt && scopedPolicy(receipt.policy, cityId, relation);
    if (!receipt || typeof receipt.replay !== "boolean" || !policy || !matchesCommand(policy, command, actorId)) {
      throw new DshPublicError(502, "OPERATION_RESULT_UNKNOWN");
    }
    return { policy, replay: receipt.replay };
  } };
}

export async function getOperatorStoreRegistrationPolicy(
  origin: string, cityId: string, relation: StoreRelation, bearer: string,
  signal?: AbortSignal,
): Promise<OperatorStoreRegistrationPolicy> {
  const request = prepareRegistrationPolicyRead(cityId, relation);
  if (!isIdentityCredential(bearer)) throw new DshPublicError(401, "UNAUTHENTICATED");
  return request.admit(await privateOwnerRequest(origin, request.path, bearer, "GET", undefined, signal));
}

/** An ambiguous PATCH outcome must retain its operationId and payload. */
export async function changeOperatorStoreRegistrationPolicy(
  origin: string, cityId: string, relation: StoreRelation, bearer: string,
  change: OperatorStoreRegistrationChange, signal?: AbortSignal,
): Promise<OperatorStoreRegistrationResult> {
  // Preserve the native admission order: scope, credential, then command.
  scopedPath(cityId, relation, dshOperations.changeOperatorStoreRegistrationPolicy.path);
  if (!isIdentityCredential(bearer)) throw new DshPublicError(401, "UNAUTHENTICATED");
  const request = prepareRegistrationPolicyWrite(cityId, relation, change);
  return request.admit(await privateOwnerRequest(origin, request.path, bearer, "PATCH", request.change, signal));
}
