import { isolatedNativeDshOrigin } from "@bthwani/dsh";
import { isolatedIdentityStorageOrigin } from "@bthwani/identity";
import { isolatedNativeWltOrigin } from "@bthwani/wlt";
import { isDevice } from "expo-device";
import { Platform } from "react-native";

// Expo supplies the environment. Each SDK admits its own native endpoint.
// Capture that selection once; consumers never receive raw native topology.
const identity = process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_IDENTITY_ORIGIN;
export const customerOwnerConfiguration = Object.freeze({
  nativeIdentityOrigin: isolatedIdentityStorageOrigin(identity),
  nativeDshOrigin: isolatedNativeDshOrigin(Platform.OS, isDevice, identity, process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_DSH_ORIGIN, __DEV__),
  nativeWltOrigin: isolatedNativeWltOrigin(Platform.OS, isDevice, identity, process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_WLT_ORIGIN, __DEV__),
  publicDshOrigin: process.env.EXPO_PUBLIC_DSH_API_URL ?? "",
  initialCity: process.env.EXPO_PUBLIC_DSH_CITY_ID ?? "sanaa",
  customerWebOrigin: process.env.EXPO_PUBLIC_BTHWANI_CUSTOMER_WEB_ORIGIN,
});
