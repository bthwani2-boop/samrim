import { createMobileAppearanceRoot, useMobileAppearance } from "@bthwani/expo-experience/appearance";
import * as Location from "expo-location";
import { Stack } from "expo-router";
import * as SecureStore from "expo-secure-store";
import * as TaskManager from "expo-task-manager";
import { useEffect, useState } from "react";
import { AppState, Platform, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { createRetiredMissionLocationCleanup } from "../src/features/location/retired-mission-location";

// The synchronous TaskManager import also enables the SDK's undefined-task
// retirement on a background launch. Never define or restart the retired collector.
const retireMissionLocation = createRetiredMissionLocationCleanup({
  isTaskRegisteredAsync: TaskManager.isTaskRegisteredAsync,
  stopLocationUpdatesAsync: Location.stopLocationUpdatesAsync,
});

function CaptainRoutes({ backgroundColor }: Readonly<{ backgroundColor: string }>) {
  const { theme } = useMobileAppearance();
  const [unconfirmed, setUnconfirmed] = useState(false);

  useEffect(() => {
    if (Platform.OS !== "android" && Platform.OS !== "ios") return;
    let mounted = true;
    function reconcile() {
      void retireMissionLocation().then(confirmed => {
        if (!confirmed) console.warn("Retired Captain mission location registration could not be confirmed absent.");
        if (mounted) setUnconfirmed(!confirmed);
      });
    }
    reconcile();
    const subscription = AppState.addEventListener("change", state => {
      if (state === "active") reconcile();
    });
    return () => {
      mounted = false;
      subscription.remove();
    };
  }, []);

  return (
    <View style={{ flex: 1, backgroundColor }}>
      {unconfirmed ? (
        <SafeAreaView edges={["top"]} style={{ paddingHorizontal: 16, paddingVertical: 8, backgroundColor: theme.surface }}>
          <Text accessibilityRole="alert" accessibilityLiveRegion="polite" style={{ color: theme.warningText }}>
            تعذّر تأكيد إيقاف تسجيل الموقع السابق. تحقق من إذن الموقع في الخلفية من إعدادات الجهاز.
          </Text>
        </SafeAreaView>
      ) : null}
      <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor } }} />
    </View>
  );
}

// Keep the registered app's persisted preference key across upgrades.
export default createMobileAppearanceRoot(
  "bthwani.stage4.captain.theme",
  SecureStore.getItemAsync,
  SecureStore.setItemAsync,
  backgroundColor => <CaptainRoutes backgroundColor={backgroundColor} />,
);
