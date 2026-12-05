import { createBrowserCustomerCommerce, isPublicId, parseFavoriteStorePage, parseFavoriteStoreState } from "@bthwani/dsh";
import { createBrowserIdentitySession } from "@bthwani/identity";
import { createDirectCustomerOwner, createWebCustomerOwner, ownerInvalid } from "../access/customer-owner-session.ts";
import { directCustomerOwnerOrigins, readCustomerAdmission, usesDirectCustomerSession } from "../access/customer-session-transport.web.ts";

export function createFavoriteStoresTransport() {
  if (usesDirectCustomerSession()) {
    const origins = directCustomerOwnerOrigins();
    const owner = createDirectCustomerOwner(createBrowserIdentitySession(origins.identity, "customer"));
    const sdk = (session: Parameters<typeof createBrowserCustomerCommerce>[2]) =>
      createBrowserCustomerCommerce(origins.identity, origins.dsh, session);
    return {
      verifyFavoriteSession: owner.verifySession,
      readFavoriteStores(signal: AbortSignal, actor?: string, after?: string) {
        if (after !== undefined && !isPublicId(after)) return Promise.reject(ownerInvalid());
        return owner.execute(signal, actor, false, (session, lifetime) => sdk(session).listFavorites(lifetime, after));
      },
      readFavoriteStore(signal: AbortSignal, id: string, actor?: string) {
        if (!isPublicId(id)) return Promise.reject(ownerInvalid());
        return owner.execute(signal, actor, false, (session, lifetime) => sdk(session).getFavorite(lifetime, id));
      },
      writeFavoriteStore(signal: AbortSignal, actor: string, id: string, favorite: boolean) {
        if (!isPublicId(id) || typeof favorite !== "boolean" || typeof actor !== "string" || !actor) return Promise.reject(ownerInvalid());
        return owner.execute(signal, actor, true, (session, lifetime, dispatch) => sdk(session).setFavorite(lifetime, id, favorite, dispatch));
      },
    };
  }
  // Retain the admitted isolated transition until its consumers and rights
  // are proven migrated. Never fall back to it from a failed direct request.
  const owner = createWebCustomerOwner(readCustomerAdmission, "/api/customer-auth/favorite-stores", 4096);
  return {
    verifyFavoriteSession: owner.verifySession,
    readFavoriteStores(signal: AbortSignal, actor?: string, after?: string) {
      if (after !== undefined && !isPublicId(after)) return Promise.reject(ownerInvalid());
      return owner.execute(signal, actor, new URLSearchParams(after ? { after } : {}), "GET",
        (value, current) => parseFavoriteStorePage(value, current, after));
    },
    readFavoriteStore(signal: AbortSignal, id: string, actor?: string) {
      if (!isPublicId(id)) return Promise.reject(ownerInvalid());
      return owner.execute(signal, actor, new URLSearchParams({ storeId: id }), "GET",
        (value, current) => parseFavoriteStoreState(value, current, id));
    },
    writeFavoriteStore(signal: AbortSignal, actor: string, id: string, favorite: boolean) {
      if (!isPublicId(id) || typeof favorite !== "boolean" || typeof actor !== "string" || !actor) return Promise.reject(ownerInvalid());
      return owner.execute(signal, actor, new URLSearchParams({ storeId: id, favorite: String(favorite) }), "PUT",
        (value, current) => parseFavoriteStoreState(value, current, id, favorite));
    },
  };
}
