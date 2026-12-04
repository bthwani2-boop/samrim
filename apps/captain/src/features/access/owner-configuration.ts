import { isolatedIdentityStorageOrigin } from "@bthwani/identity";
import { Platform } from "react-native";

// Expo resolves the public environment variables at bundle time. This is
// application configuration only; owner clients retain endpoint admission.
export const captainOwnerConfiguration = Object.freeze({
  platform: Platform.OS,
  development: __DEV__,
  identityOrigin: isolatedIdentityStorageOrigin(process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_IDENTITY_ORIGIN) ?? undefined,
  dshOrigin: process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_DSH_ORIGIN ?? "",
  wltOrigin: process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_WLT_ORIGIN,
});
