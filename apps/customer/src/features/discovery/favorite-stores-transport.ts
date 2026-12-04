import { readCustomerAdmission, withVerifiedNativeCustomerRead } from "../access/customer-session-transport";
import { customerOwnerConfiguration } from "../access/owner-configuration";
import { createNativeFavoriteStores } from "./favorite-stores-session.ts";

const native = createNativeFavoriteStores({
  configuration: () => customerOwnerConfiguration,
  readAdmission: readCustomerAdmission,
  withRead: withVerifiedNativeCustomerRead,
});

export const { verifyFavoriteSession, readFavoriteStores, readFavoriteStore, writeFavoriteStore } = native;
