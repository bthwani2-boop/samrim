import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import * as Notifications from "expo-notifications";
import { useFocusEffect } from "expo-router";
import { useCallback, useState, useSyncExternalStore } from "react";
import { AppState, Linking, Platform, Pressable, Text, View } from "react-native";
import { createDeviceNotificationController } from "../device/device-readiness";

/** Device permission only; no token, notification delivery or inbox authority. */
export default function CaptainDeviceNotificationSettings() {
  const { theme } = useMobileAppearance();
  const supported = Platform.OS === "android" || Platform.OS === "ios";
  const [owner] = useState(() => createDeviceNotificationController({
    platform: Platform.OS,
    limitedStatuses: [Notifications.IosAuthorizationStatus.PROVISIONAL, Notifications.IosAuthorizationStatus.EPHEMERAL],
    getPermission: Notifications.getPermissionsAsync,
    openSettings: () => Linking.openSettings(),
  }));
  const reading = useSyncExternalStore(owner.subscribe, owner.getSnapshot, owner.getServerSnapshot);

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
  const canAct = supported && reading.kind !== "checking" && reading.kind !== "opening";
  return (
    <View testID="captain-device-notifications" style={{ gap: 10, padding: 18, borderWidth: 1,
      borderColor: theme.borderColor, borderRadius: 14, backgroundColor: theme.surface }}>
      <Text accessibilityRole="header" style={{ color: theme.color, fontWeight: "700", fontSize: 18 }}>إشعارات الجهاز</Text>
      {!supported ? (
        <Text style={{ color: theme.colorSecondary }}>يمكنك إدارة إذن الإشعارات من تطبيق الهاتف.</Text>
      ) : reading.kind === "checking" || reading.kind === "opening" ? (
        <Text accessibilityLiveRegion="polite" style={{ color: theme.colorSecondary }}>
          {reading.kind === "opening" ? "جارٍ فتح الإعدادات…" : "جارٍ التحقق من إذن الإشعارات…"}
        </Text>
      ) : reading.kind === "settings-failed" ? (
        <Text testID="captain-notifications-settings-error" accessibilityRole="alert"
          style={{ color: theme.warningText }}>تعذّر فتح إعدادات التطبيق. حاول مجددًا.</Text>
      ) : reading.kind === "unavailable" ? (
        <Text testID="captain-notifications-read-error" accessibilityRole="alert"
          style={{ color: theme.warningText }}>تعذّر التحقق من الإذن. أعد المحاولة.</Text>
      ) : (
        <Text testID="captain-notifications-permission" style={{ color: reading.permission === "granted" ? theme.successText : theme.warningText }}>
          {reading.permission === "granted" ? "إذن الإشعارات ممنوح"
            : reading.permission === "limited" ? "إذن الإشعارات محدود" : "إذن الإشعارات غير ممنوح"}
        </Text>
      )}
      {canAct ? (
        <>
          <Pressable accessibilityRole="button" testID="captain-notifications-settings"
            onPress={() => void owner.command(reading)} style={actionStyle}>
            <Text style={{ color: theme.interactiveText }}>فتح إعدادات التطبيق</Text>
          </Pressable>
          <Pressable accessibilityRole="button" testID="captain-notifications-refresh" onPress={() => void owner.refresh(reading)} style={actionStyle}>
            <Text style={{ color: theme.interactiveText }}>إعادة التحقق</Text>
          </Pressable>
        </>
      ) : null}
      <Text style={{ color: theme.colorSecondary, lineHeight: 24 }}>
        هذه حالة إذن الجهاز فقط، وليست تأكيدًا على تفعيل إشعارات الطلبات أو وصولها.
      </Text>
    </View>
  );
}
