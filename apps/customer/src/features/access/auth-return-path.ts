import { isPublicId } from "@bthwani/dsh";
import { type BrowseParams, readStoreBrowseScope } from "../stores/store-browse";

/** Navigation only: the destination independently rechecks owner authority.
 * An Offer selector is meaningful only on the two public Store surfaces.
 */
export function customerAuthDestination(value: unknown, storeId?: unknown, offer?: unknown, browse: BrowseParams = {}) {
  if (offer !== undefined && (!isPublicId(offer) ||
    (value !== "/store/[id]" && value !== "/storefront/[storeId]"))) return "/" as const;
  if (storeId === undefined) {
    if (offer !== undefined) return "/" as const;
    switch (value) {
      case "/account":
      case "/wallet":
      case "/addresses":
      case "/orders":
      case "/multi-store-checkout":
        return value;
      default:
        return "/" as const;
    }
  }
  if (!isPublicId(storeId)) return "/" as const;
  switch (value) {
    case "/cart/[storeId]":
      return { pathname: "/cart/[storeId]", params: { storeId } } as const;
    case "/checkout":
      return { pathname: "/checkout", params: { storeId } } as const;
    case "/store/[id]":
    case "/storefront/[storeId]": {
      const { scope } = readStoreBrowseScope(browse, "");
      const params = { ...(scope.city ? scope : {}), ...(isPublicId(offer) ? { offer } : {}) };
      return value === "/store/[id]"
        ? { pathname: value, params: { ...params, id: storeId } } as const
        : { pathname: value, params: { ...params, storeId } } as const;
    }
    default:
      return "/" as const;
  }
}
