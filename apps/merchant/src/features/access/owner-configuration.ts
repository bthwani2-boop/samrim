import { isolatedIdentityStorageOrigin } from "@bthwani/identity";
import { isolatedNativeWltOrigin } from "@bthwani/wlt";
import { isDevice } from "expo-device";
import { Platform } from "react-native";

// One app-local configuration; direct service clients own validation.
export const merchantOwnerConfiguration = Object.freeze({
  platform: Platform.OS,
  isDevice,
  development: __DEV__,
  identityOrigin: isolatedIdentityStorageOrigin(process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_IDENTITY_ORIGIN, "http") ?? undefined,
  dshOrigin: process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_DSH_ORIGIN,
  wltOrigin: process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_WLT_ORIGIN,
  customerWebOrigin: process.env.EXPO_PUBLIC_BTHWANI_CUSTOMER_WEB_ORIGIN,
});
const config = merchantOwnerConfiguration;
export const merchantNativeWalletOrigin = isolatedNativeWltOrigin(
  config.platform, config.isDevice, config.identityOrigin, config.wltOrigin, config.development, "read",
);
export const merchantNativeConsentOrigin = isolatedNativeWltOrigin(
  config.platform, config.isDevice, config.identityOrigin, config.wltOrigin, config.development, "merchant-consent",
);
