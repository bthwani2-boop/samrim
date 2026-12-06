import { readCustomerAdmission, withVerifiedNativeCustomerRead } from "../access/customer-session-transport";
import { customerOwnerConfiguration } from "../access/owner-configuration";
import { createNativeCartDirectoryTransport } from "./cart-directory-session.ts";


export const { cartDirectoryConfigured, verifyCartDirectorySession, readVerifiedCartDirectory } = createNativeCartDirectoryTransport({
  origin: customerOwnerConfiguration.nativeDshOrigin,
  readAdmission: readCustomerAdmission,
  withRead: withVerifiedNativeCustomerRead,
});
