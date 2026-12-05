import { readCustomerAdmission, withVerifiedNativeCustomerRead } from "../access/customer-session-transport";
import { customerOwnerConfiguration } from "../access/owner-configuration";
import { createNativeFavoriteStores } from "./favorite-stores-session.ts";

export function createFavoriteStoresTransport() { return createNativeFavoriteStores({
  configuration: () => customerOwnerConfiguration,
  readAdmission: readCustomerAdmission,
  withRead: withVerifiedNativeCustomerRead,
}); }
