import { createDeviceNotificationController, describeDeviceNotification, deviceNotificationCopy } from "@bthwani/device-readiness";
import { bindDeviceNotificationFocus } from "@bthwani/device-readiness/notification-focus";
import * as Notifications from "expo-notifications";
import { useFocusEffect } from "expo-router";
import { useCallback, useState, useSyncExternalStore } from "react";
import { AppState, Linking, Platform, Pressable, Text, View } from "react-native";
import { useMobileAppearance } from "./appearance";

/** Device permission only; no token, notification delivery or inbox authority. */
export function DeviceNotificationSettings({ testIdPrefix }: Readonly<{ testIdPrefix: string }>) {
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

  useFocusEffect(useCallback(() => bindDeviceNotificationFocus(Platform.OS, AppState, owner), [owner]));

  const actionStyle = { borderWidth: 1, borderColor: theme.borderColor, borderRadius: 10,
    minHeight: 48, justifyContent: "center" as const, paddingHorizontal: 14,
    alignSelf: "flex-start" as const };
  const colors = { secondary: theme.colorSecondary, warning: theme.warningText, success: theme.successText };

  return (
    <View testID={`${testIdPrefix}-device-notifications`} style={{ gap: 10, padding: 18, borderWidth: 1,
      borderColor: theme.borderColor, borderRadius: 14, backgroundColor: theme.surface }}>
      <Text accessibilityRole="header" style={{ color: theme.color, fontWeight: "700", fontSize: 18 }}>{deviceNotificationCopy.title}</Text>
      <Text testID={presentation.status ? `${testIdPrefix}-notifications-${presentation.status}` : undefined}
        accessibilityRole={presentation.feedback === "alert" ? "alert" : undefined}
        accessibilityLiveRegion={presentation.feedback === "polite" ? "polite" : undefined}
        style={{ color: colors[presentation.tone] }}>{presentation.message}</Text>
      {presentation.canAct ? (
        <>
          <Pressable accessibilityRole="button" testID={`${testIdPrefix}-notifications-settings`}
            onPress={() => void owner.command(reading)} style={actionStyle}>
            <Text style={{ color: theme.interactiveText }}>{deviceNotificationCopy.settings}</Text>
          </Pressable>
          <Pressable accessibilityRole="button" testID={`${testIdPrefix}-notifications-refresh`} onPress={() => void owner.refresh(reading)} style={actionStyle}>
            <Text style={{ color: theme.interactiveText }}>{deviceNotificationCopy.refresh}</Text>
          </Pressable>
        </>
      ) : null}
      <Text style={{ color: theme.colorSecondary, lineHeight: 24 }}>{deviceNotificationCopy.scope}</Text>
    </View>
  );
}
