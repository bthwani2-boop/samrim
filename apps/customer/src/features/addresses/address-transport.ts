import { isDevice } from "expo-device";
import { Platform } from "react-native";
import { readCustomerAdmission, withVerifiedNativeCustomerRead } from "../access/customer-session-transport";
import { createNativeAddressTransport } from "./address-session.ts";

export const {
  verifyAddressSession, readVerifiedAddresses, readVerifiedAddress, writeVerifiedAddress, readVerifiedDeliveryServiceability,
} = createNativeAddressTransport({
  platform: Platform.OS,
  isDevice,
  identityOrigin: process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_IDENTITY_ORIGIN,
  dshOrigin: process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_DSH_ORIGIN,
  readAdmission: readCustomerAdmission,
  withRead: withVerifiedNativeCustomerRead,
});
