import { createMobileAppearanceRoot } from "@bthwani/expo-experience/appearance";
import { Stack } from "expo-router";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import { captainMissionLocation } from "../src/features/location/background-location-tracking";

// Expo TaskManager requires background task definitions at module scope.
if (Platform.OS === "android" || Platform.OS === "ios") {
  void captainMissionLocation.registerTask({ platform: Platform.OS }).catch(() => {});
}

// Keep the registered app's persisted preference key across upgrades.
export default createMobileAppearanceRoot(
  "bthwani.stage4.captain.theme",
  SecureStore.getItemAsync,
  SecureStore.setItemAsync,
  backgroundColor => <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor } }} />,
);
