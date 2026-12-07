import { readCustomerAdmission, withVerifiedNativeCustomerRead } from "../access/customer-session-transport";
import { customerOwnerConfiguration } from "../access/owner-configuration";
import { createNativeAddressTransport } from "./address-operations.ts";

export const {
  verifyAddressSession, readVerifiedAddresses, readVerifiedAddress, writeVerifiedAddress, readVerifiedDeliveryServiceability,
} = createNativeAddressTransport({
  origin: customerOwnerConfiguration.nativeDshOrigin,
  readAdmission: readCustomerAdmission,
  withRead: withVerifiedNativeCustomerRead,
});
