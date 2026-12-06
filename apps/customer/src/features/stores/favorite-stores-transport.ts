import { getCustomerFavoriteStore, isPublicId, listCustomerFavoriteStores, setCustomerFavoriteStore } from "@bthwani/dsh";
import { createNativeCustomerOwner, ownerInvalid } from "../access/customer-owner-session";
import { readCustomerAdmission, withVerifiedNativeCustomerRead } from "../access/customer-session-transport";
import { customerOwnerConfiguration } from "../access/owner-configuration";

export function createFavoriteStoresTransport() {
  const owner = createNativeCustomerOwner({
    origin: customerOwnerConfiguration.nativeDshOrigin,
    readAdmission: readCustomerAdmission,
    withRead: withVerifiedNativeCustomerRead,
  });
  return {
    verifyFavoriteSession: owner.verifySession,
    readFavoriteStores(signal: AbortSignal, actor?: string, after?: string) {
      if (after !== undefined && !isPublicId(after)) return Promise.reject(ownerInvalid());
      return owner.execute(signal, actor, false, (origin, bearer, current, lifetime) =>
        listCustomerFavoriteStores(origin, bearer, current, after, lifetime));
    },
    readFavoriteStore(signal: AbortSignal, id: string, actor?: string) {
      if (!isPublicId(id)) return Promise.reject(ownerInvalid());
      return owner.execute(signal, actor, false, (origin, bearer, current, lifetime) =>
        getCustomerFavoriteStore(origin, bearer, current, id, lifetime));
    },
    writeFavoriteStore(signal: AbortSignal, actor: string, id: string, favorite: boolean) {
      if (!isPublicId(id) || typeof favorite !== "boolean" || typeof actor !== "string" || !actor) return Promise.reject(ownerInvalid());
      return owner.execute(signal, actor, true, (origin, bearer, current, lifetime) =>
        setCustomerFavoriteStore(origin, bearer, current, id, favorite, lifetime));
    },
  };
}
