import { DshPublicError, validOwnerActorId } from "./client-core.ts";
import { dshOperations } from "./generated/dsh-operations.ts";
import { privateOwnerRequest } from "./private-owner-request.ts";

export type FavoriteStoreState = Readonly<{ actorId: string; storeId: string; favorite: boolean }>;
export type FavoriteStorePage = Readonly<{ actorId: string; storeIds: string[]; nextCursor?: string }>;

const pageLimit = 20;
const bearerRule = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;

export function isFavoriteStoreId(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9-]{1,64}$/.test(value);
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exact(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function invalid(): never {
  throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
}

function requireContext(bearer: string, actor: string): void {
  if (typeof bearer !== "string" || !bearerRule.test(bearer) || !validOwnerActorId(actor)) {
    throw new DshPublicError(401, "UNAUTHENTICATED");
  }
}

export function parseFavoriteStoreState(value: unknown, actor: string, id: string, expected?: boolean): FavoriteStoreState {
  if (!validOwnerActorId(actor) || !isFavoriteStoreId(id) || !record(value) ||
      !exact(value, ["actorId", "storeId", "favorite"]) || value.actorId !== actor ||
      value.storeId !== id || typeof value.favorite !== "boolean" ||
      (expected !== undefined && value.favorite !== expected)) return invalid();
  return { actorId: actor, storeId: id, favorite: value.favorite };
}

export function parseFavoriteStorePage(value: unknown, actor: string, after = ""): FavoriteStorePage {
  if (!validOwnerActorId(actor) || (after !== "" && !isFavoriteStoreId(after)) || !record(value)) return invalid();
  const hasCursor = Object.hasOwn(value, "nextCursor");
  if (!exact(value, hasCursor ? ["actorId", "storeIds", "nextCursor"] : ["actorId", "storeIds"]) ||
      value.actorId !== actor || !Array.isArray(value.storeIds) || value.storeIds.length > pageLimit) return invalid();
  const storeIds: string[] = [];
  let previous = after;
  for (const id of value.storeIds) {
    if (!isFavoriteStoreId(id) || id <= previous) return invalid();
    storeIds.push(id);
    previous = id;
  }
  if (!hasCursor) return { actorId: actor, storeIds };
  if (storeIds.length !== pageLimit || value.nextCursor !== previous) return invalid();
  return { actorId: actor, storeIds, nextCursor: previous };
}

export async function listCustomerFavoriteStores(
  origin: string, bearer: string, actor: string, after?: string, signal?: AbortSignal,
): Promise<FavoriteStorePage> {
  requireContext(bearer, actor);
  if (after !== undefined && !isFavoriteStoreId(after)) throw new DshPublicError(400, "INVALID_REQUEST");
  const operation = dshOperations.listCurrentCustomerFavoriteStores;
  const path = after === undefined ? operation.path : operation.path + "?after=" + after;
  const value = await privateOwnerRequest(origin, path, bearer, operation.method, undefined, signal);
  return parseFavoriteStorePage(value, actor, after);
}

export async function getCustomerFavoriteStore(
  origin: string, bearer: string, actor: string, id: string, signal?: AbortSignal,
): Promise<FavoriteStoreState> {
  requireContext(bearer, actor);
  if (!isFavoriteStoreId(id)) throw new DshPublicError(400, "INVALID_REQUEST");
  const operation = dshOperations.getCurrentCustomerFavoriteStore;
  const value = await privateOwnerRequest(origin, operation.path.replace("{storeID}", id), bearer, operation.method, undefined, signal);
  return parseFavoriteStoreState(value, actor, id);
}

export async function setCustomerFavoriteStore(
  origin: string, bearer: string, actor: string, id: string, favorite: boolean, signal?: AbortSignal,
): Promise<FavoriteStoreState> {
  requireContext(bearer, actor);
  if (!isFavoriteStoreId(id) || typeof favorite !== "boolean") throw new DshPublicError(400, "INVALID_REQUEST");
  const operation = dshOperations.setCurrentCustomerFavoriteStore;
  try {
    const value = await privateOwnerRequest(origin, operation.path.replace("{storeID}", id), bearer, operation.method, { favorite }, signal);
    return parseFavoriteStoreState(value, actor, id, favorite);
  } catch (error) {
    if (error instanceof DshPublicError && [400, 401, 403, 404].includes(error.status)) throw error;
    throw new DshPublicError(503, "OPERATION_RESULT_UNKNOWN");
  }
}
