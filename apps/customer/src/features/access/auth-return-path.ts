import { isCustomerCartStoreId, isPublicId } from "@bthwani/dsh";

/** Navigation only: the destination independently rechecks owner authority.
 * An Offer selector is meaningful only on the two public Store surfaces.
 */
export function customerAuthDestination(value: unknown, storeId?: unknown, offer?: unknown) {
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
  if (!isCustomerCartStoreId(storeId)) return "/" as const;
  const selection = isPublicId(offer) ? { offer } : {};
  switch (value) {
    case "/cart/[storeId]":
      return { pathname: "/cart/[storeId]", params: { storeId } } as const;
    case "/checkout":
      return { pathname: "/checkout", params: { storeId } } as const;
    case "/store/[id]":
      return { pathname: "/store/[id]", params: { id: storeId, ...selection } } as const;
    case "/storefront/[storeId]":
      return { pathname: "/storefront/[storeId]", params: { storeId, ...selection } } as const;
    default:
      return "/" as const;
  }
}
