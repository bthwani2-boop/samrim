import { readCustomerAdmission, withVerifiedNativeCustomerRead } from "../access/customer-session-transport";
import { customerOwnerConfiguration } from "../access/owner-configuration";
import { createNativeCartDirectoryTransport } from "./cart-directory-operations.ts";


export const { isCartDirectoryConfigured, verifyCartDirectorySession, readVerifiedCartDirectory } = createNativeCartDirectoryTransport({
  origin: customerOwnerConfiguration.nativeDshOrigin,
  readAdmission: readCustomerAdmission,
  withRead: withVerifiedNativeCustomerRead,
});
