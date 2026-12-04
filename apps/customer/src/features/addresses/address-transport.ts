import { readCustomerAdmission, withVerifiedNativeCustomerRead } from "../access/customer-session-transport";
import { customerOwnerConfiguration } from "../access/owner-configuration";
import { createNativeAddressTransport } from "./address-session.ts";

export const {
  verifyAddressSession, readVerifiedAddresses, readVerifiedAddress, writeVerifiedAddress, readVerifiedDeliveryServiceability,
} = createNativeAddressTransport({
  ...customerOwnerConfiguration,
  readAdmission: readCustomerAdmission,
  withRead: withVerifiedNativeCustomerRead,
});
