import { getCustomerFavoriteStore, isFavoriteStoreId, listCustomerFavoriteStores, setCustomerFavoriteStore } from "@bthwani/dsh";
import { createNativeCustomerOwner, type NativeOwnerDependencies, ownerInvalid } from "../access/customer-owner-session.ts";

export function createNativeFavoriteStores(dependencies: NativeOwnerDependencies) {
  const owner = createNativeCustomerOwner(dependencies);
  return {
    verifyFavoriteSession: owner.verifySession,
    readFavoriteStores(signal: AbortSignal, actor?: string, after?: string) {
      if (after !== undefined && !isFavoriteStoreId(after)) return Promise.reject(ownerInvalid());
      return owner.execute(signal, actor, false, (origin, bearer, current, lifetime) =>
        listCustomerFavoriteStores(origin, bearer, current, after, lifetime));
    },
    readFavoriteStore(signal: AbortSignal, id: string, actor?: string) {
      if (!isFavoriteStoreId(id)) return Promise.reject(ownerInvalid());
      return owner.execute(signal, actor, false, (origin, bearer, current, lifetime) =>
        getCustomerFavoriteStore(origin, bearer, current, id, lifetime));
    },
    writeFavoriteStore(signal: AbortSignal, actor: string, id: string, favorite: boolean) {
      if (!isFavoriteStoreId(id) || typeof favorite !== "boolean" || typeof actor !== "string" || !actor) return Promise.reject(ownerInvalid());
      return owner.execute(signal, actor, true, (origin, bearer, current, lifetime) =>
        setCustomerFavoriteStore(origin, bearer, current, id, favorite, lifetime));
    },
  };
}
