import { isCustomerCartStoreId } from "@bthwani/dsh";

/**
 * Navigation only: exact local route and canonical Store selector where
 * needed. The destination independently verifies current owner authority.
 */
export function customerAuthDestination(value: unknown, storeId?: unknown) {
  if (storeId === undefined) {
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
  switch (value) {
    case "/cart/[storeId]":
      return { pathname: "/cart/[storeId]", params: { storeId } } as const;
    case "/checkout":
      return { pathname: "/checkout", params: { storeId } } as const;
    case "/store/[id]":
      return { pathname: "/store/[id]", params: { id: storeId } } as const;
    case "/storefront/[storeId]":
      return { pathname: "/storefront/[storeId]", params: { storeId } } as const;
    default:
      return "/" as const;
  }
}
