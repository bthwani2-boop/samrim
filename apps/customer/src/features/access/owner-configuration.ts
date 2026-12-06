import { isolatedNativeDshOrigin, resolveDshBrowserOrigin } from "@bthwani/dsh";
import { isolatedIdentityStorageOrigin } from "@bthwani/identity";
import { isolatedNativeWltOrigin } from "@bthwani/wlt";
import { isDevice } from "expo-device";
import { Platform } from "react-native";

// Expo supplies the environment; each SDK admits its own endpoint.
// Public Web reads use the DSH browser setting, never the native public destination.
// Native anonymous discovery retains its separate credential-free endpoint.
const identity = process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_IDENTITY_ORIGIN;
export const customerOwnerConfiguration = Object.freeze({
  nativeIdentityOrigin: isolatedIdentityStorageOrigin(identity),
  nativeDshOrigin: isolatedNativeDshOrigin(Platform.OS, isDevice, identity, process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_DSH_ORIGIN, __DEV__),
  nativeWltOrigin: isolatedNativeWltOrigin(Platform.OS, isDevice, identity, process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_WLT_ORIGIN, __DEV__),
  publicDshOrigin: Platform.OS === "web"
    ? resolveDshBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN)
    : process.env.EXPO_PUBLIC_DSH_API_URL ?? "",
  initialCity: process.env.EXPO_PUBLIC_DSH_CITY_ID ?? "sanaa",
  customerWebOrigin: process.env.EXPO_PUBLIC_BTHWANI_CUSTOMER_WEB_ORIGIN,
});
