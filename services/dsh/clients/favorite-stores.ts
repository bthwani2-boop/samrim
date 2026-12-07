import { captureJsonArray, captureJsonRecord, exactJsonKeys } from "@bthwani/http-json";
import { isIdentityActorId, isIdentityCredential } from "@bthwani/identity";
import { dshOperations } from "./generated/dsh-operations.ts";
import { DshPublicError } from "./owner-error.ts";
import { privateOwnerRequest } from "./private-owner-request.ts";
import { isPublicId } from "./wire-values.ts";

export type FavoriteStoreState = Readonly<{ actorId: string; storeId: string; favorite: boolean }>;
export type FavoriteStorePage = Readonly<{ actorId: string; storeIds: readonly string[]; nextCursor?: string }>;

const pageLimit = 20;


function invalid(): never {
  throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
}

function requireContext(bearer: string, actor: string): void {
  if (!isIdentityCredential(bearer) || !isIdentityActorId(actor)) {
    throw new DshPublicError(401, "UNAUTHENTICATED");
  }
}

export function parseFavoriteStoreState(raw: unknown, actor: string, id: string, expected?: boolean): FavoriteStoreState {
  const value = captureJsonRecord(raw);
  if (!isIdentityActorId(actor) || !isPublicId(id) || !value ||
      !exactJsonKeys(value, ["actorId", "storeId", "favorite"]) || value.actorId !== actor ||
      value.storeId !== id || typeof value.favorite !== "boolean" ||
      (expected !== undefined && value.favorite !== expected)) return invalid();
  return Object.freeze({ actorId: actor, storeId: id, favorite: value.favorite });
}

export function parseFavoriteStorePage(raw: unknown, actor: string, after = ""): FavoriteStorePage {
  const value = captureJsonRecord(raw);
  if (!isIdentityActorId(actor) || (after !== "" && !isPublicId(after)) || !value) return invalid();
  const hasCursor = Object.hasOwn(value, "nextCursor");
  const received = captureJsonArray(value.storeIds, pageLimit);
  if (!exactJsonKeys(value, hasCursor ? ["actorId", "storeIds", "nextCursor"] : ["actorId", "storeIds"]) ||
      value.actorId !== actor || !received) return invalid();
  const storeIds: string[] = [];
  let previous = after;
  for (const id of received) {
    if (!isPublicId(id) || id <= previous) return invalid();
    storeIds.push(id);
    previous = id;
  }
  if (hasCursor && (storeIds.length !== pageLimit || value.nextCursor !== previous)) return invalid();
  return Object.freeze({
    actorId: actor, storeIds: Object.freeze(storeIds), ...(hasCursor ? { nextCursor: previous } : {}),
  });
}

export async function listCustomerFavoriteStores(
  origin: string, bearer: string, actor: string, after?: string, signal?: AbortSignal,
): Promise<FavoriteStorePage> {
  requireContext(bearer, actor);
  if (after !== undefined && !isPublicId(after)) throw new DshPublicError(400, "INVALID_REQUEST");
  const operation = dshOperations.listCurrentCustomerFavoriteStores;
  const path = after === undefined ? operation.path : operation.path + "?after=" + after;
  const value = await privateOwnerRequest(origin, path, bearer, operation.method, undefined, signal);
  return parseFavoriteStorePage(value, actor, after);
}

export async function getCustomerFavoriteStore(
  origin: string, bearer: string, actor: string, id: string, signal?: AbortSignal,
): Promise<FavoriteStoreState> {
  requireContext(bearer, actor);
  if (!isPublicId(id)) throw new DshPublicError(400, "INVALID_REQUEST");
  const operation = dshOperations.getCurrentCustomerFavoriteStore;
  const value = await privateOwnerRequest(origin, operation.path.replace("{storeID}", id), bearer, operation.method, undefined, signal);
  return parseFavoriteStoreState(value, actor, id);
}

export async function setCustomerFavoriteStore(
  origin: string, bearer: string, actor: string, id: string, favorite: boolean, signal?: AbortSignal,
): Promise<FavoriteStoreState> {
  requireContext(bearer, actor);
  if (!isPublicId(id) || typeof favorite !== "boolean") throw new DshPublicError(400, "INVALID_REQUEST");
  const operation = dshOperations.setCurrentCustomerFavoriteStore;
  try {
    const value = await privateOwnerRequest(origin, operation.path.replace("{storeID}", id), bearer, operation.method, { favorite }, signal);
    return parseFavoriteStoreState(value, actor, id, favorite);
  } catch (error) {
    if (error instanceof DshPublicError && [400, 401, 403, 404].includes(error.status)) throw error;
    throw new DshPublicError(503, "OPERATION_RESULT_UNKNOWN");
  }
}
