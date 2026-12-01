import { createDeviceNotificationController, describeDeviceNotification, deviceNotificationCopy } from "@bthwani/device-readiness";
import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import * as Notifications from "expo-notifications";
import { useFocusEffect } from "expo-router";
import { useCallback, useState, useSyncExternalStore } from "react";
import { AppState, Linking, Platform, Pressable, Text, View } from "react-native";

/** Device permission only; no token, notification delivery or inbox authority. */
export default function MerchantDeviceNotificationSettings() {
  const { theme } = useMobileAppearance();
  const supported = Platform.OS === "android" || Platform.OS === "ios";
  const [owner] = useState(() => createDeviceNotificationController({
    platform: Platform.OS,
    iosAuthorization: Notifications.IosAuthorizationStatus,
    getPermission: Notifications.getPermissionsAsync,
    openSettings: () => Linking.openSettings(),
  }));
  const reading = useSyncExternalStore(owner.subscribe, owner.getSnapshot, owner.getServerSnapshot);
  const presentation = describeDeviceNotification(reading, supported);

  useFocusEffect(useCallback(() => {
    if (!supported) return;
    const focus = owner.focus(AppState.currentState === "active");
    const subscription = AppState.addEventListener("change", state => focus.setActive(state === "active"));
    return () => {
      subscription.remove();
      focus.dispose();
    };
  }, [owner, supported]));

  const actionStyle = { borderWidth: 1, borderColor: theme.borderColor, borderRadius: 10,
    minHeight: 48, justifyContent: "center" as const, paddingHorizontal: 14,
    alignSelf: "flex-start" as const };
  const colors = { secondary: theme.colorSecondary, warning: theme.warningText, success: theme.successText };

  return (
    <View testID="merchant-device-notifications" style={{ gap: 10, padding: 18, borderWidth: 1,
      borderColor: theme.borderColor, borderRadius: 14, backgroundColor: theme.surface }}>
      <Text accessibilityRole="header" style={{ color: theme.color, fontWeight: "700", fontSize: 18 }}>{deviceNotificationCopy.title}</Text>
      <Text testID={presentation.status ? `merchant-notifications-${presentation.status}` : undefined}
        accessibilityRole={presentation.feedback === "alert" ? "alert" : undefined}
        accessibilityLiveRegion={presentation.feedback === "polite" ? "polite" : undefined}
        style={{ color: colors[presentation.tone] }}>{presentation.message}</Text>
      {presentation.canAct ? (
        <>
          <Pressable accessibilityRole="button" testID="merchant-notifications-settings"
            onPress={() => void owner.command(reading)} style={actionStyle}>
            <Text style={{ color: theme.interactiveText }}>{deviceNotificationCopy.settings}</Text>
          </Pressable>
          <Pressable accessibilityRole="button" testID="merchant-notifications-refresh" onPress={() => void owner.refresh(reading)} style={actionStyle}>
            <Text style={{ color: theme.interactiveText }}>{deviceNotificationCopy.refresh}</Text>
          </Pressable>
        </>
      ) : null}
      <Text style={{ color: theme.colorSecondary, lineHeight: 24 }}>{deviceNotificationCopy.scope}</Text>
    </View>
  );
}
