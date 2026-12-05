import { readCustomerAdmission, withVerifiedNativeCustomerRead } from "../access/customer-session-transport";
import { customerOwnerConfiguration } from "../access/owner-configuration";
import { createNativeCartDirectoryTransport } from "./cart-directory-session.ts";

export const cartDirectoryReadOnly = () => false;

export const { cartDirectoryConfigured, verifyCartDirectorySession, readVerifiedCartDirectory } = createNativeCartDirectoryTransport({
  platform: customerOwnerConfiguration.platform,
  physicalDevice: customerOwnerConfiguration.isDevice,
  development: customerOwnerConfiguration.development,
  identity: customerOwnerConfiguration.identityOrigin,
  owner: customerOwnerConfiguration.dshOrigin,
  readAdmission: readCustomerAdmission,
  withRead: withVerifiedNativeCustomerRead,
});
