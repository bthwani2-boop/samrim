import { isolatedNativeDshOrigin } from "@bthwani/dsh";
import { isolatedIdentityStorageOrigin } from "@bthwani/identity";
import { isolatedNativeWltOrigin } from "@bthwani/wlt";
import { isDevice } from "expo-device";
import { Platform } from "react-native";

// Native endpoint selection is owned by each service SDK. No local alternate topology.
const identityOrigin = isolatedIdentityStorageOrigin(process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_IDENTITY_ORIGIN, "http") ?? undefined;
export const merchantOwnerConfiguration = Object.freeze({
  platform: Platform.OS,
  isDevice,
  development: __DEV__,
  identityOrigin,
  dshOrigin: isolatedNativeDshOrigin(Platform.OS, isDevice, identityOrigin, process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_DSH_ORIGIN, __DEV__),
  wltOrigin: isolatedNativeWltOrigin(Platform.OS, isDevice, identityOrigin, process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_WLT_ORIGIN, __DEV__),
  customerWebOrigin: process.env.EXPO_PUBLIC_BTHWANI_CUSTOMER_WEB_ORIGIN,
});
