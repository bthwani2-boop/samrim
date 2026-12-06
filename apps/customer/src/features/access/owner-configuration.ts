import { isDevice } from "expo-device";
import { Platform } from "react-native";
import { resolveCustomerOwnerConfiguration } from "./owner-configuration-values";

// Expo substitutes explicit environment settings at the native composition boundary.
// The SDKs own endpoint admission; public discovery never carries credentials.
export const customerOwnerConfiguration = resolveCustomerOwnerConfiguration({
  platform: Platform.OS,
  isDevice,
  development: __DEV__,
  identity: process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_IDENTITY_ORIGIN,
  dsh: process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_DSH_ORIGIN,
  wlt: process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_WLT_ORIGIN,
  browserDsh: process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN,
  publicDsh: process.env.EXPO_PUBLIC_DSH_API_URL,
  initialCity: process.env.EXPO_PUBLIC_DSH_CITY_ID,
  customerWebOrigin: process.env.EXPO_PUBLIC_BTHWANI_CUSTOMER_WEB_ORIGIN,
});
