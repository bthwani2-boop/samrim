import { createMobileAppearanceRoot } from "@bthwani/expo-experience/appearance";
import { Stack } from "expo-router";
import * as SecureStore from "expo-secure-store";

// Keep the registered app's persisted preference key across upgrades.
export default createMobileAppearanceRoot(
  "bthwani.stage4.captain.theme",
  SecureStore.getItemAsync,
  SecureStore.setItemAsync,
  backgroundColor => <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor } }} />,
);
