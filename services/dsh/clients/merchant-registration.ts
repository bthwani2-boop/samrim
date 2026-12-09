import { captureJsonArray, captureJsonRecord, exactJsonKeys } from "@bthwani/http-json";
import type { BrowserIdentitySession } from "@bthwani/identity";
import { dshOperations } from "./generated/dsh-operations.ts";
import { type MerchantOwnedStore, merchantOwnedStoreFrom, normalizeMerchantStoreName } from "./merchant-standing.ts";
/** DSH-owned Store registration; Identity grants an actor role, not a Store. */
import { DshPublicError } from "./owner-error.ts";
import { createBrowserDshAccess, privateOwnerRequest } from "./private-owner-request.ts";
import { isRegistrationRevision, isRegistrationTermsText, isRegistrationTermsVersion } from "./registration-policy-evidence.ts";
import { isStoreRelation, type StoreRelation } from "./store-relation.ts";
import { isDshOperationId, isPublicId } from "./wire-values.ts";


export type MerchantRegistrationChoice = Readonly<{
  cityId: string;
  relation: StoreRelation;
  policyVersion: number;
  termsVersion: string;
  termsText: string;
}>;
export type MerchantRegistrationOptions = Readonly<{
  choices: readonly MerchantRegistrationChoice[];
  verticals: readonly string[];
}>;
export type MerchantStoreRegistration = {
  operationId: string;
  name: string;
  cityId: string;
  verticalId: string;
  relation: MerchantRegistrationChoice["relation"];
  latitude: number;
  longitude: number;
  policyVersion: number;
  termsVersion: string;
  acceptedTerms: true;
};
export type MerchantRegistrationResult = Readonly<{
  store: MerchantOwnedStore;
  replay: boolean;
}>;
export type MerchantRegistrationReceipt = Readonly<{
  operationId: string;
  store: MerchantOwnedStore;
}>;

// 100 choices * 4000 Unicode scalars * six JSON escape bytes, plus
// bounded IDs, metadata and verticals.
export const merchantRegistrationOptionsByteLimit = 2_500_000;
const receiptLimit = 65536;
const requestKeys = ["operationId", "name", "cityId", "verticalId", "relation", "latitude",
  "longitude", "policyVersion", "termsVersion", "acceptedTerms"];
function coordinate(value: unknown, maximum: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= maximum;
}

export function parseMerchantRegistrationOptions(body: unknown): MerchantRegistrationOptions {
  const envelope = captureJsonRecord(body);
  if (!envelope || !exactJsonKeys(envelope, ["choices", "verticals"])) {
    throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  }
  const rows = captureJsonArray(envelope.choices, 100);
  const verticals = captureJsonArray(envelope.verticals, 100);
  if (!rows || !verticals || (rows.length > 0 && verticals.length === 0) ||
      !verticals.every(isPublicId) || new Set(verticals).size !== verticals.length) {
    throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  }
  const choices: MerchantRegistrationChoice[] = [];
  const seen = new Set<string>();
  for (const entry of rows) {
    const choice = captureJsonRecord(entry);
    if (!choice || !exactJsonKeys(choice, ["cityId", "relation", "policyVersion", "termsVersion", "termsText"]) ||
        !isPublicId(choice.cityId) || !isStoreRelation(choice.relation) || !isRegistrationRevision(choice.policyVersion, true) ||
        !isRegistrationTermsVersion(choice.termsVersion) || !isRegistrationTermsText(choice.termsText)) {
      throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
    }
    const scope = choice.cityId + ":" + choice.relation;
    if (seen.has(scope)) throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
    seen.add(scope);
    choices.push(Object.freeze({ cityId: choice.cityId, relation: choice.relation, policyVersion: choice.policyVersion,
      termsVersion: choice.termsVersion, termsText: choice.termsText }));
  }
  return Object.freeze({ choices: Object.freeze(choices), verticals: Object.freeze(verticals) });
}

export function parseMerchantRegistrationResult(body: unknown): MerchantRegistrationResult {
  const envelope = captureJsonRecord(body);
  const store = envelope && merchantOwnedStoreFrom(envelope.store);
  if (!envelope || !exactJsonKeys(envelope, ["store", "replay"]) || typeof envelope.replay !== "boolean" || !store) {
    throw new DshPublicError(502, "OPERATION_RESULT_UNKNOWN");
  }
  return Object.freeze({ store, replay: envelope.replay });
}

export function parseMerchantRegistrationReceipt(body: unknown, operationId: string): MerchantRegistrationReceipt {
  const envelope = captureJsonRecord(body);
  const store = envelope && merchantOwnedStoreFrom(envelope.store);
  if (!isDshOperationId(operationId) || !envelope ||
    !exactJsonKeys(envelope, ["operationId", "store"]) || envelope.operationId !== operationId || !store) {
    throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  }
  return Object.freeze({ operationId, store });
}

/** Capture the exact wire command once. Never serialize or confirm against a
 * caller-owned object after an asynchronous boundary.
 */
function registrationSnapshot(input: unknown): MerchantStoreRegistration | null {
  const v = captureJsonRecord(input);
  const name = normalizeMerchantStoreName(v?.name);
  if (!v || !exactJsonKeys(v, requestKeys) || name === null ||
      !isDshOperationId(v.operationId) ||
      !isPublicId(v.cityId) || !isPublicId(v.verticalId) ||
      !isStoreRelation(v.relation) || !coordinate(v.latitude, 90) || !coordinate(v.longitude, 180) ||
      !isRegistrationRevision(v.policyVersion, true) || !isRegistrationTermsVersion(v.termsVersion) || v.acceptedTerms !== true) {
    return null;
  }
  return Object.freeze({
    operationId: v.operationId, name, cityId: v.cityId, verticalId: v.verticalId,
    relation: v.relation, latitude: v.latitude, longitude: v.longitude,
    policyVersion: v.policyVersion, termsVersion: v.termsVersion, acceptedTerms: true,
  });
}

export function validMerchantStoreRegistration(input: unknown): input is MerchantStoreRegistration {
  return registrationSnapshot(input) !== null;
}

export function prepareMerchantStoreRegistration(input: unknown): Readonly<MerchantStoreRegistration> {
  const command = registrationSnapshot(input);
  if (!command) throw new DshPublicError(400, "INVALID_STORE_REGISTRATION");
  return command;
}

/** The shared owner transport has already admitted the actual HTTP status
 * against replay. Bind the detached receipt to the original admitted command.
 * Fresh creation is unpublished; replay returns the current owned Store.
 */
function confirmMerchantRegistrationResult(
  body: unknown, command: Readonly<MerchantStoreRegistration>,
): MerchantRegistrationResult {
  const result = parseMerchantRegistrationResult(body);
  if (result.store.relation !== command.relation
    || (!result.replay && (result.store.published || result.store.name !== command.name))) {
    throw new DshPublicError(502, "OPERATION_RESULT_UNKNOWN");
  }
  return result;
}

export function isMerchantRegistrationRejection(status: number, code: unknown): boolean {
  return (status === 400 && code === "INVALID_STORE_REGISTRATION")
    || (status === 401 && code === "UNAUTHENTICATED")
    || (status === 403 && (code === "STORE_REGISTRATION_CLOSED" || code === "STORE_OPERATION_FORBIDDEN"))
    || (status === 409 && (code === "STORE_REGISTRATION_POLICY_CHANGED" || code === "IDEMPOTENCY_KEY_REUSED"));
}

export async function readMerchantRegistrationOptions(origin: string, bearer: string, signal?: AbortSignal) {
  return parseMerchantRegistrationOptions(await privateOwnerRequest(origin, dshOperations.getMerchantStoreRegistrationOptions.path,
    bearer, "GET", undefined, signal, [200], merchantRegistrationOptionsByteLimit));
}
export async function registerMerchantStore(origin: string, bearer: string, input: MerchantStoreRegistration, signal?: AbortSignal): Promise<MerchantRegistrationResult> {
  const command = prepareMerchantStoreRegistration(input);
  return confirmMerchantRegistrationResult(await privateOwnerRequest(origin, dshOperations.registerMerchantStore.path,
    bearer, "POST", command, signal, [200, 201], receiptLimit), command);
}
function receiptPath(operationId: string) {
  if (!isDshOperationId(operationId)) throw new DshPublicError(400, "INVALID_STORE_REGISTRATION");
  return dshOperations.getMerchantStoreRegistrationReceipt.path.replace("{operationID}", encodeURIComponent(operationId));
}
export async function readMerchantRegistrationReceipt(origin: string, bearer: string, operationId: string, signal?: AbortSignal): Promise<MerchantRegistrationReceipt> {
  return parseMerchantRegistrationReceipt(await privateOwnerRequest(origin, receiptPath(operationId),
    bearer, "GET", undefined, signal, [200], receiptLimit), operationId);
}
export function createBrowserMerchantRegistration(identityOrigin: string, origin: string, session: BrowserIdentitySession) {
  const { execute } = createBrowserDshAccess(identityOrigin, origin, session, ["merchant"]);
  return {
    options(signal: AbortSignal) {
      const id = "getMerchantStoreRegistrationOptions";
      return execute(signal, id, dshOperations[id].path, undefined, parseMerchantRegistrationOptions, merchantRegistrationOptionsByteLimit);
    },
    register(input: MerchantStoreRegistration, signal: AbortSignal) {
      const command = prepareMerchantStoreRegistration(input);
      const id = "registerMerchantStore";
      return execute(signal, id, dshOperations[id].path, command, body => confirmMerchantRegistrationResult(body, command), receiptLimit);
    },
    receipt(operationId: string, signal: AbortSignal) {
      const id = "getMerchantStoreRegistrationReceipt";
      return execute(signal, id, receiptPath(operationId), undefined, body => parseMerchantRegistrationReceipt(body, operationId), receiptLimit);
    },
  };
}
