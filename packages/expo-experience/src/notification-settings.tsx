import { createDeviceNotificationController, describeDeviceNotification, deviceNotificationCopy } from "@bthwani/device-readiness";
import { bindNativeDeviceFocus } from "@bthwani/device-readiness/route-foreground";
import { Button, Column, Text as ExpoText, Host } from "@expo/ui";
import * as Notifications from "expo-notifications";
import { useFocusEffect } from "expo-router";
import { useCallback, useState, useSyncExternalStore } from "react";
import { AppState, Linking, Platform, Text, useWindowDimensions, View } from "react-native";
import { useMobileAppearance } from "./appearance";
import { acquireNativePushToken, type NativePushTokenResult } from "./push-registration";

type PushRegistrationStatus =
  | Readonly<{ kind: "idle" }>
  | Readonly<{ kind: "registering" }>
  | Readonly<{ kind: "registered" }>
  | Readonly<{ kind: "error" }>;

/** Device permission and optional native push device registration with DSH. */
export function DeviceNotificationSettings({
  testIdPrefix,
  onRegisterPushDevice,
  easProjectId,
}: Readonly<{
  testIdPrefix: string;
  onRegisterPushDevice?: (token: NativePushTokenResult, signal: AbortSignal) => Promise<void>;
  easProjectId?: string;
}>) {
  const { theme, themeName } = useMobileAppearance();
  const { fontScale } = useWindowDimensions();
  const supported = Platform.OS === "android" || Platform.OS === "ios";
  const [pushState, setPushState] = useState<PushRegistrationStatus>({ kind: "idle" });
  const [owner] = useState(() => createDeviceNotificationController({
    platform: Platform.OS,
    iosAuthorization: Notifications.IosAuthorizationStatus,
    getPermission: Notifications.getPermissionsAsync,
    openSettings: () => Linking.openSettings(),
  }));
  const reading = useSyncExternalStore(owner.subscribe, owner.getSnapshot, owner.getServerSnapshot);
  const presentation = describeDeviceNotification(reading, supported);

  useFocusEffect(useCallback(() => bindNativeDeviceFocus(Platform.OS, AppState, owner), [owner]));

  const registerDevice = useCallback(async () => {
    if (!onRegisterPushDevice || !supported || reading.kind !== "ready" || reading.permission !== "granted") return;
    setPushState({ kind: "registering" });
    const controller = new AbortController();
    try {
      const projectId = easProjectId ?? "";
      const token = await acquireNativePushToken({
        platform: Platform.OS,
        permissionGranted: true,
        easProjectId: projectId,
        mode: projectId ? "expo" : "fcm",
      });
      if (!token) {
        setPushState({ kind: "error" });
        return;
      }
      await onRegisterPushDevice(token, controller.signal);
      setPushState({ kind: "registered" });
    } catch {
      setPushState({ kind: "error" });
    }
  }, [easProjectId, onRegisterPushDevice, reading, supported]);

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
            {onRegisterPushDevice && reading.kind === "ready" && reading.permission === "granted" ? (
              <Button variant="outlined" testID={testIdPrefix + "-notifications-register-push"}
                onPress={() => void registerDevice()} style={actionStyle}>
                <ExpoText textStyle={{ color: theme.interactiveText }}>
                  {pushState.kind === "registering" ? "جارٍ تسجيل الجهاز…" : "تسجيل الجهاز للإشعارات البعيدة"}
                </ExpoText>
              </Button>
            ) : null}
          </Column>
        </Host>
      ) : null}
      {pushState.kind === "registered" ? (
        <Text testID={testIdPrefix + "-notifications-push-registered"} style={{ color: theme.successText }}>
          تم تسجيل هذا الجهاز لاستقبال الإشعارات لدى DSH.
        </Text>
      ) : pushState.kind === "error" ? (
        <Text testID={testIdPrefix + "-notifications-push-error"} accessibilityRole="alert" style={{ color: theme.warningText }}>
          تعذّر تسجيل هذا الجهاز لاستقبال الإشعارات لدى DSH.
        </Text>
      ) : null}
      <Text style={{ color: theme.colorSecondary, lineHeight: 24 }}>{deviceNotificationCopy.scope}</Text>
    </View>
  );
}
