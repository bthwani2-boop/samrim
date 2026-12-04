import { isolatedNativeDshOrigin } from "@bthwani/dsh";
import { isolatedNativeWltOrigin } from "@bthwani/wlt";
import { isDevice } from "expo-device";
import { Platform } from "react-native";

// Expo owns environment resolution; service SDKs own endpoint admission.
export const customerOwnerConfiguration = Object.freeze({
  platform: Platform.OS,
  isDevice,
  development: __DEV__,
  identityOrigin: process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_IDENTITY_ORIGIN,
  dshOrigin: process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_DSH_ORIGIN,
  wltOrigin: process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_WLT_ORIGIN,
  publicDshOrigin: process.env.EXPO_PUBLIC_DSH_API_URL ?? "",
  initialCity: process.env.EXPO_PUBLIC_DSH_CITY_ID ?? "sanaa",
  customerWebOrigin: process.env.EXPO_PUBLIC_BTHWANI_CUSTOMER_WEB_ORIGIN,
});
const config = customerOwnerConfiguration;
export const customerNativeDshOrigin = isolatedNativeDshOrigin(
  config.platform, config.isDevice, config.identityOrigin, config.dshOrigin, config.development,
);
export const customerNativeWalletOrigin = isolatedNativeWltOrigin(
  config.platform, config.isDevice, config.identityOrigin, config.wltOrigin, config.development, "read",
);
