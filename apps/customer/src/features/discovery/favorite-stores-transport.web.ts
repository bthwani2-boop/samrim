import { isFavoriteStoreId, parseFavoriteStorePage, parseFavoriteStoreState } from "@bthwani/dsh";
import { createWebCustomerOwner, ownerInvalid } from "../access/customer-owner-session.ts";
import { readCustomerAdmission } from "../access/customer-session-transport.web.ts";

const owner = createWebCustomerOwner(readCustomerAdmission, "/api/customer-auth/favorite-stores", 4096);
export const verifyFavoriteSession = owner.verifySession;
export function readFavoriteStores(signal: AbortSignal, actor?: string, after?: string) {
  if (after !== undefined && !isFavoriteStoreId(after)) return Promise.reject(ownerInvalid());
  return owner.execute(signal, actor, new URLSearchParams(after ? { after } : {}), "GET",
    (value, current) => parseFavoriteStorePage(value, current, after));
}
export function readFavoriteStore(signal: AbortSignal, id: string, actor?: string) {
  if (!isFavoriteStoreId(id)) return Promise.reject(ownerInvalid());
  return owner.execute(signal, actor, new URLSearchParams({ storeId: id }), "GET",
    (value, current) => parseFavoriteStoreState(value, current, id));
}
export function writeFavoriteStore(signal: AbortSignal, actor: string, id: string, favorite: boolean) {
  if (!isFavoriteStoreId(id) || typeof favorite !== "boolean" || typeof actor !== "string" || !actor) return Promise.reject(ownerInvalid());
  return owner.execute(signal, actor, new URLSearchParams({ storeId: id, favorite: String(favorite) }), "PUT",
    (value, current) => parseFavoriteStoreState(value, current, id, favorite));
}
