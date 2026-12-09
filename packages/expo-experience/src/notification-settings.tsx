import { createDeviceNotificationController, describeDeviceNotification, deviceNotificationCopy } from "@bthwani/device-readiness";
import { bindNativeDeviceFocus } from "@bthwani/device-readiness/route-foreground";
import { Button, Column, Text as ExpoText, Host } from "@expo/ui";
import * as Notifications from "expo-notifications";
import { useFocusEffect } from "expo-router";
import { useCallback, useState, useSyncExternalStore } from "react";
import { AppState, Linking, Platform, Text, useWindowDimensions, View } from "react-native";
import { useMobileAppearance } from "./appearance";

/** Device permission only; no token, notification delivery or inbox authority. */
export function DeviceNotificationSettings({ testIdPrefix }: Readonly<{ testIdPrefix: string }>) {
  const { theme, themeName } = useMobileAppearance();
  const { fontScale } = useWindowDimensions();
  const supported = Platform.OS === "android" || Platform.OS === "ios";
  const [owner] = useState(() => createDeviceNotificationController({
    platform: Platform.OS,
    iosAuthorization: Notifications.IosAuthorizationStatus,
    getPermission: Notifications.getPermissionsAsync,
    openSettings: () => Linking.openSettings(),
  }));
  const reading = useSyncExternalStore(owner.subscribe, owner.getSnapshot, owner.getServerSnapshot);
  const presentation = describeDeviceNotification(reading, supported);

  useFocusEffect(useCallback(() => bindNativeDeviceFocus(Platform.OS, AppState, owner), [owner]));

  const actionStyle = { height: Math.max(48, 20 * fontScale + 28), borderRadius: 10 };
  const colors = { secondary: theme.colorSecondary, warning: theme.warningText, success: theme.successText };

  return (
    <View testID={testIdPrefix + "-device-notifications"} style={{ gap: 10, padding: 18, borderWidth: 1,
      borderColor: theme.borderColor, borderRadius: 14, backgroundColor: theme.surface }}>
      <Text accessibilityRole="header" style={{ color: theme.color, fontWeight: "700", fontSize: 18 }}>{deviceNotificationCopy.title}</Text>
      <Text testID={presentation.status ? testIdPrefix + "-notifications-" + presentation.status : undefined}
        accessibilityRole={presentation.feedback === "alert" ? "alert" : undefined}
        accessibilityLiveRegion={presentation.feedback === "polite" ? "polite" : undefined}
        style={{ color: colors[presentation.tone] }}>{presentation.message}</Text>
      {presentation.canAct ? (
        <Host colorScheme={themeName} seedColor={theme.brandAction} matchContents={{ vertical: true }} style={{ alignSelf: "stretch" }}>
          <Column spacing={10}>
            <Button variant="outlined" testID={testIdPrefix + "-notifications-settings"}
              onPress={() => void owner.command(reading)} style={actionStyle}>
              <ExpoText textStyle={{ color: theme.interactiveText }}>{deviceNotificationCopy.settings}</ExpoText>
            </Button>
            <Button variant="outlined" testID={testIdPrefix + "-notifications-refresh"}
              onPress={() => void owner.refresh(reading)} style={actionStyle}>
              <ExpoText textStyle={{ color: theme.interactiveText }}>{deviceNotificationCopy.refresh}</ExpoText>
            </Button>
          </Column>
        </Host>
      ) : null}
      <Text style={{ color: theme.colorSecondary, lineHeight: 24 }}>{deviceNotificationCopy.scope}</Text>
    </View>
  );
}
