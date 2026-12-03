import { isDevice } from "expo-device";
import { Platform } from "react-native";
import { readCustomerAdmission, withVerifiedNativeCustomerRead } from "../access/customer-session-transport";
import { createNativeCartDirectoryTransport } from "./cart-directory-session.ts";

export const { cartDirectoryConfigured, verifyCartDirectorySession, readVerifiedCartDirectory } = createNativeCartDirectoryTransport({
  platform: Platform.OS,
  physicalDevice: isDevice,
  identity: process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_IDENTITY_ORIGIN,
  owner: process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_DSH_ORIGIN,
  readAdmission: readCustomerAdmission,
  withRead: withVerifiedNativeCustomerRead,
});
