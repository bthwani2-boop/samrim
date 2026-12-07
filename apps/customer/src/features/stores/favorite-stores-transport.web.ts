import { createBrowserCustomerCommerce, isPublicId, resolveDshBrowserOrigin } from "@bthwani/dsh";
import { createBrowserIdentitySession, resolveIdentityBrowserOrigin } from "@bthwani/identity";
import { createDirectCustomerOwner, ownerInvalid } from "../access/customer-owner-session.ts";

export function createFavoriteStoresTransport() {
  const identityOrigin = resolveIdentityBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN);
  const dshOrigin = resolveDshBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN);
  const owner = createDirectCustomerOwner(createBrowserIdentitySession(identityOrigin, "customer"));
  const sdk = (session: Parameters<typeof createBrowserCustomerCommerce>[2]) =>
    createBrowserCustomerCommerce(identityOrigin, dshOrigin, session);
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
