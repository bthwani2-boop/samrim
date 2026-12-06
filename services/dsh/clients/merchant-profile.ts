import { type BrowserIdentitySession, isIdentityActorId } from "@bthwani/identity";
import { DshPublicError, isPublicId } from "./client-core.ts";
import { dshOperations } from "./generated/dsh-operations.ts";
import { createBrowserDshAccess, privateOwnerRequest } from "./private-owner-request.ts";

export interface MerchantStoreProfile {
  storeId: string;
  actorId: string;
  name: string;
  description: string;
  published: boolean;
  version: number;
}

export interface MerchantStoreProfileChange {
  operationId: string;
  expectedVersion: number;
  name: string;
  description: string;
}

export interface MerchantStoreProfileResult {
  profile: MerchantStoreProfile;
  replay: boolean;
}

const commandKeys = ["operationId", "expectedVersion", "name", "description"];
const profileKeys = ["storeId", "actorId", "name", "description", "published", "version"];
const receiptKeys = ["profile", "replay"];

// Read only the exact own enumerable data fields of a JSON object. Neither
// validation nor serialization may execute an input accessor or custom toJSON.
function dataRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  try {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
    const fields = Object.getOwnPropertyDescriptors(value);
    if (Reflect.ownKeys(fields).length !== keys.length) return null;
    const record: Record<string, unknown> = {};
    for (const key of keys) {
      if (!Object.hasOwn(fields, key)) return null;
      const field = fields[key];
      if (!field?.enumerable || !Object.hasOwn(field, "value")) return null;
      record[key] = field.value;
    }
    return record;
  } catch {
    return null;
  }
}

function validText(value: unknown, min: number, max: number): value is string {
  // Match Go strings.TrimSpace (Unicode White_Space), not ECMAScript trim.
  if (typeof value !== "string" || /^\p{White_Space}|\p{White_Space}$/u.test(value) ||
      /[\p{Cc}\p{Cs}]/u.test(value)) return false;
  const length = Array.from(value).length;
  return length >= min && length <= max;
}

function version(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}


function profileCommand(value: unknown): Readonly<MerchantStoreProfileChange> | null {
  const c = dataRecord(value, commandKeys);
  if (!c || typeof c.operationId !== "string" || !/^[A-Za-z0-9._-]{8,128}$/u.test(c.operationId) ||
      !version(c.expectedVersion) || c.expectedVersion >= Number.MAX_SAFE_INTEGER ||
      !validText(c.name, 1, 120) || !validText(c.description, 0, 1000)) return null;
  return Object.freeze({
    operationId: c.operationId,
    expectedVersion: c.expectedVersion,
    name: c.name,
    description: c.description,
  });
}

export function validMerchantStoreProfileChange(value: unknown): value is MerchantStoreProfileChange {
  return profileCommand(value) !== null;
}

// One immutable command is captured before any asynchronous credential or HTTP
// boundary. A receipt is always checked against those same transmitted fields.
export function prepareMerchantStoreProfileChange(value: unknown): Readonly<MerchantStoreProfileChange> {
  const command = profileCommand(value);
  if (!command) throw new DshPublicError(400, "INVALID_STORE_PROFILE");
  return command;
}

export function parseMerchantStoreProfile(value: unknown, storeId: string, actorId: string): MerchantStoreProfile {
  const p = dataRecord(value, profileKeys);
  if (!p || !isPublicId(p.storeId) || p.storeId !== storeId ||
      !isIdentityActorId(p.actorId) || p.actorId !== actorId ||
      !validText(p.name, 1, 120) || !validText(p.description, 0, 1000) ||
      typeof p.published !== "boolean" || !version(p.version)) {
    throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  }
  return {
    storeId: p.storeId, actorId: p.actorId, name: p.name, description: p.description,
    published: p.published, version: p.version,
  };
}

export function confirmMerchantStoreProfileResult(
  value: unknown, storeId: string, actorId: string, change: Readonly<MerchantStoreProfileChange>,
): MerchantStoreProfileResult {
  try {
    const command = profileCommand(change);
    const result = dataRecord(value, receiptKeys);
    if (!command || !result || typeof result.replay !== "boolean") throw new Error("invalid receipt");
    const profile = parseMerchantStoreProfile(result.profile, storeId, actorId);
    if (profile.published || profile.version !== command.expectedVersion + 1 ||
        profile.name !== command.name || profile.description !== command.description) {
      throw new Error("mismatched receipt");
    }
    return { profile, replay: result.replay };
  } catch {
    throw new DshPublicError(502, "OPERATION_RESULT_UNKNOWN");
  }
}

function pathFor(path: string, storeId: string, actorId: string): string {
  if (!isPublicId(storeId)) throw new DshPublicError(400, "STORE_ID_INVALID");
  if (!isIdentityActorId(actorId)) throw new DshPublicError(400, "INVALID_STORE_PROFILE");
  return path.replace("{storeID}", storeId);
}

export async function getMerchantStoreProfile(
  origin: string, storeId: string, actorId: string, bearer: string, signal?: AbortSignal,
): Promise<MerchantStoreProfile> {
  const body = await privateOwnerRequest(
    origin, pathFor(dshOperations.getMerchantStoreProfile.path, storeId, actorId), bearer, "GET", undefined, signal,
  );
  return parseMerchantStoreProfile(body, storeId, actorId);
}

export async function changeMerchantStoreProfile(
  origin: string, storeId: string, actorId: string, bearer: string,
  change: Readonly<MerchantStoreProfileChange>, signal?: AbortSignal,
): Promise<MerchantStoreProfileResult> {
  const command = prepareMerchantStoreProfileChange(change);
  const body = await privateOwnerRequest(
    origin, pathFor(dshOperations.changeMerchantStoreProfile.path, storeId, actorId), bearer, "PATCH", command, signal,
  );
  return confirmMerchantStoreProfileResult(body, storeId, actorId, command);
}

export function createBrowserMerchantStoreProfile(identityOrigin: string, origin: string, session: BrowserIdentitySession) {
  const { actorId } = session;
  const execute = createBrowserDshAccess(identityOrigin, origin, session, "merchant");
  return {
    read(storeId: string, signal: AbortSignal) {
      const id = "getMerchantStoreProfile";
      return execute(signal, id, pathFor(dshOperations[id].path, storeId, actorId), undefined,
        value => parseMerchantStoreProfile(value, storeId, actorId));
    },
    save(storeId: string, change: Readonly<MerchantStoreProfileChange>, signal: AbortSignal) {
      const id = "changeMerchantStoreProfile";
      const command = prepareMerchantStoreProfileChange(change);
      return execute(signal, id, pathFor(dshOperations[id].path, storeId, actorId), command,
        value => confirmMerchantStoreProfileResult(value, storeId, actorId, command));
    },
  };
}
