import { isIdentityCredential } from "@bthwani/identity";
/** DSH-owned Store registration; Identity grants an actor role, not a Store. */
import { consumeOwnerResponse, DshPublicError, endpoint, fetchOwnerHeaders, readBoundedOwnerJSON, trimOwnerWhitespace } from "./client-core.ts";
import { dshOperations } from "./generated/dsh-operations.ts";
import { type MerchantOwnedStore, merchantOwnedStoreFrom, normalizeMerchantStoreName } from "./merchant-standing.ts";
import { exactOwnerKeys, ownerList, ownerRecord } from "./owner-data.ts";
import { isPublicId } from "./public-discovery.ts";

export type MerchantRegistrationChoice = {
  cityId: string;
  relation: "MARKETPLACE" | "DIRECT";
  policyVersion: number;
  termsVersion: string;
  termsText: string;
};
export type MerchantRegistrationOptions = { choices: MerchantRegistrationChoice[]; verticals: string[] };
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
export type MerchantRegistrationResult = {
  store: MerchantOwnedStore;
  replay: boolean;
};
export type MerchantRegistrationReceipt = {
  operationId: string;
  store: MerchantOwnedStore;
};

// 100 choices * 4000 Unicode scalars * six JSON escape bytes, plus
// bounded IDs, metadata, verticals and the browser's outer envelope.
export const merchantRegistrationOptionsByteLimit = 2_500_000;
const receiptLimit = 65536;
const requestKeys = ["operationId", "name", "cityId", "verticalId", "relation", "latitude",
  "longitude", "policyVersion", "termsVersion", "acceptedTerms"];
function termsVersion(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9._-]{3,80}$/u.test(value);
}
function relation(value: unknown): value is MerchantRegistrationChoice["relation"] {
  return value === "MARKETPLACE" || value === "DIRECT";
}
function positiveVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value < Number.MAX_SAFE_INTEGER;
}
function validTerms(value: unknown): value is string {
  return typeof value === "string" && !/\p{Cs}/u.test(value) && !value.includes("\u0000")
    && trimOwnerWhitespace(value).length > 0 && [...value].length <= 4000;
}
function coordinate(value: unknown, maximum: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= maximum;
}

export function parseMerchantRegistrationOptions(body: unknown): MerchantRegistrationOptions {
  const value = ownerRecord(body);
  if (!value || !exactOwnerKeys(value, ["choices", "verticals"])) {
    throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  }
  const rows = ownerList(value.choices, 100);
  const verticals = ownerList(value.verticals, 100);
  if (!rows || !verticals || (rows.length > 0 && verticals.length === 0) ||
      !verticals.every(isPublicId) || new Set(verticals).size !== verticals.length) {
    throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  }
  const choices: MerchantRegistrationChoice[] = [];
  const used = new Set<string>();
  for (const entry of rows) {
    const c = ownerRecord(entry);
    if (!c || !exactOwnerKeys(c, ["cityId", "relation", "policyVersion", "termsVersion", "termsText"]) ||
        !isPublicId(c.cityId) || !relation(c.relation) || !positiveVersion(c.policyVersion) ||
        !termsVersion(c.termsVersion) || !validTerms(c.termsText)) {
      throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
    }
    const scope = c.cityId + ":" + c.relation;
    if (used.has(scope)) throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
    used.add(scope);
    choices.push({ cityId: c.cityId, relation: c.relation, policyVersion: c.policyVersion,
      termsVersion: c.termsVersion, termsText: c.termsText });
  }
  return { choices, verticals };
}

export function parseMerchantRegistrationResult(body: unknown): MerchantRegistrationResult {
  const value = ownerRecord(body);
  const store = value && merchantOwnedStoreFrom(value.store);
  if (!value || !exactOwnerKeys(value, ["store", "replay"]) || typeof value.replay !== "boolean" || !store) {
    throw new DshPublicError(502, "OPERATION_RESULT_UNKNOWN");
  }
  return { store, replay: value.replay };
}

export function validMerchantRegistrationOperationID(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9._-]{8,128}$/u.test(value);
}

export function parseMerchantRegistrationReceipt(body: unknown, operationId: string): MerchantRegistrationReceipt {
  const value = ownerRecord(body);
  const store = value && merchantOwnedStoreFrom(value.store);
  if (!validMerchantRegistrationOperationID(operationId) || !value ||
    !exactOwnerKeys(value, ["operationId", "store"]) || value.operationId !== operationId || !store) {
    throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  }
  return { operationId, store };
}

/** Capture the exact wire command once. Never serialize or confirm against a
 * caller-owned object after an asynchronous boundary.
 */
function registrationSnapshot(input: unknown): MerchantStoreRegistration | null {
  const v = ownerRecord(input);
  const name = normalizeMerchantStoreName(v?.name);
  if (!v || !exactOwnerKeys(v, requestKeys) || name === null ||
      !validMerchantRegistrationOperationID(v.operationId) ||
      !isPublicId(v.cityId) || !isPublicId(v.verticalId) ||
      !relation(v.relation) || !coordinate(v.latitude, 90) || !coordinate(v.longitude, 180) ||
      !positiveVersion(v.policyVersion) || !termsVersion(v.termsVersion) || v.acceptedTerms !== true) {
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

/** Fresh creation is unpublished; replay returns the current owned Store. */
export function confirmMerchantRegistrationResult(
  body: unknown, status: number, input: MerchantStoreRegistration,
): MerchantRegistrationResult {
  const result = parseMerchantRegistrationResult(body);
  const command = registrationSnapshot(input);
  if (!command || status !== (result.replay ? 200 : 201)
    || result.store.relation !== command.relation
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

async function ownerCall(
  origin: string, bearer: string, method: "GET" | "POST", path: string,
  signal?: AbortSignal, input?: Readonly<MerchantStoreRegistration>, receipt = false,
): Promise<{ body: unknown; status: number }> {
  if (!isIdentityCredential(bearer)) {
    throw new DshPublicError(401, "UNAUTHENTICATED");
  }
  const writing = method === "POST";
  const current = () => {
    if (signal?.aborted) throw new DshPublicError(0, writing ? "OPERATION_RESULT_UNKNOWN" : "OWNER_RESPONSE_STALE");
  };
  const invalid = () => new DshPublicError(502, writing ? "OPERATION_RESULT_UNKNOWN" : "OWNER_RESPONSE_INVALID");
  const url = endpoint(origin, path);
  current();
  let response: Response;
  try {
    response = await fetchOwnerHeaders(url.toString(), {
      method, redirect: "error", credentials: "omit", cache: "no-store", signal: signal ?? null,
      headers: { Accept: "application/json", Authorization: "Bearer " + bearer,
        ...(input ? { "Content-Type": "application/json" } : {}) },
      ...(input ? { body: JSON.stringify(input) } : {}),
    });
  } catch {
    current();
    throw new DshPublicError(0, writing ? "OPERATION_RESULT_UNKNOWN" : "OWNER_UNAVAILABLE");
  }
  return consumeOwnerResponse(response, async () => {
    current();
    if (!response.ok) {
      let code: string | undefined;
      try {
        const error = ownerRecord(await readBoundedOwnerJSON(response, 2048, 2048, signal, "private-json"));
        if (error && exactOwnerKeys(error, ["code"]) && typeof error.code === "string") code = error.code;
      } catch { /* A malformed failure is not a definitive owner rejection. */ }
      current();
      if (code && (isMerchantRegistrationRejection(response.status, code) || (receipt && response.status === 404 && code === "REGISTRATION_RECEIPT_NOT_FOUND"))) {
        throw new DshPublicError(response.status, code);
      }
      throw new DshPublicError(response.status, writing ? "OPERATION_RESULT_UNKNOWN" :
        (response.status === 503 && (code === "IDENTITY_OWNER_UNAVAILABLE" || code === "STORE_OWNER_UNAVAILABLE"))
          ? code : "OWNER_UNAVAILABLE");
    }
    if ((writing ? ![200, 201].includes(response.status) : response.status !== 200)) {
      throw invalid();
    }
    const limit = writing || receipt ? receiptLimit : merchantRegistrationOptionsByteLimit;
    let body: unknown;
    try {
      body = await readBoundedOwnerJSON(response, limit, limit, signal, "private-json");
    } catch {
      current();
      throw invalid();
    }
    current();
    return { body, status: response.status };
  });
}

export async function readMerchantRegistrationOptions(origin: string, bearer: string, signal?: AbortSignal) {
  const reply = await ownerCall(origin, bearer, "GET", dshOperations.getMerchantStoreRegistrationOptions.path, signal);
  return parseMerchantRegistrationOptions(reply.body);
}

export async function registerMerchantStore(
  origin: string, bearer: string, input: MerchantStoreRegistration, signal?: AbortSignal,
): Promise<MerchantRegistrationResult> {
  const command = prepareMerchantStoreRegistration(input);
  const reply = await ownerCall(origin, bearer, "POST", dshOperations.registerMerchantStore.path, signal, command);
  return confirmMerchantRegistrationResult(reply.body, reply.status, command);
}

export async function readMerchantRegistrationReceipt(
  origin: string, bearer: string, operationId: string, signal?: AbortSignal,
): Promise<MerchantRegistrationReceipt> {
  if (!validMerchantRegistrationOperationID(operationId)) throw new DshPublicError(400, "INVALID_STORE_REGISTRATION");
  const path = dshOperations.getMerchantStoreRegistrationReceipt.path.replace("{operationID}", encodeURIComponent(operationId));
  const reply = await ownerCall(origin, bearer, "GET", path, signal, undefined, true);
  return parseMerchantRegistrationReceipt(reply.body, operationId);
}
