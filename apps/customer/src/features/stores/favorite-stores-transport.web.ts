import { createBrowserCustomerCommerce, isPublicId } from "@bthwani/dsh";
import { createBrowserIdentitySession } from "@bthwani/identity";
import { customerBrowserOrigins } from "../access/browser-owner-configuration.ts";
import { createDirectCustomerOwner, ownerInvalid } from "../access/customer-owner-session.ts";

export function createFavoriteStoresTransport() {
  const origins = customerBrowserOrigins();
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
