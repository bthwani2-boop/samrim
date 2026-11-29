import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import * as Location from "expo-location";
import { useFocusEffect } from "expo-router";
import { useCallback, useState, useSyncExternalStore } from "react";
import { AppState, Linking, Platform, Pressable, Text, View } from "react-native";
import { createDeviceLocationController } from "../device/device-readiness";

/** Device readiness only: no position collection, background tracking or dispatch authority. */
export default function CaptainDeviceLocationReadiness() {
  const { theme } = useMobileAppearance();
  const [owner] = useState(() => createDeviceLocationController({
    getPermission: Location.getForegroundPermissionsAsync,
    getServices: Location.hasServicesEnabledAsync,
    requestPermission: Location.requestForegroundPermissionsAsync,
    openSettings: () => Linking.openSettings(),
  }));
  const reading = useSyncExternalStore(owner.subscribe, owner.getSnapshot, owner.getServerSnapshot);

  useFocusEffect(useCallback(() => {
    if (Platform.OS === "web") return;
    const focus = owner.focus(AppState.currentState === "active");
    const subscription = AppState.addEventListener("change", state => focus.setActive(state === "active"));
    return () => {
      subscription.remove();
      focus.dispose();
    };
  }, [owner]));

  const actionStyle = { borderWidth: 1, borderColor: theme.borderColor, borderRadius: 10,
    minHeight: 48, justifyContent: "center" as const, paddingHorizontal: 14, alignSelf: "flex-start" as const };
  return (
    <View testID="captain-device-location" style={{ gap: 10, padding: 18, borderWidth: 1,
      borderColor: theme.borderColor, borderRadius: 14, backgroundColor: theme.surface }}>
      <Text accessibilityRole="header" style={{ color: theme.color, fontWeight: "700", fontSize: 18 }}>الموقع على الجهاز</Text>
      {Platform.OS === "web" ? (
        <Text style={{ color: theme.colorSecondary }}>تحقق من إعدادات الموقع في تطبيق الهاتف.</Text>
      ) : reading.kind === "checking" || reading.kind === "opening" ? (
        <Text accessibilityLiveRegion="polite" style={{ color: theme.colorSecondary }}>جارٍ التحقق من إعدادات الموقع…</Text>
      ) : reading.kind === "unavailable" || reading.kind === "settings-failed" ? (
        <Text accessibilityRole="alert" style={{ color: theme.warningText }}>تعذّر التحقق من الموقع. أعد المحاولة.</Text>
      ) : (
        <>
          <Text testID="captain-location-permission" style={{ color: reading.granted ? theme.successText : theme.warningText }}>
            {reading.granted ? "إذن الموقع متاح" : "إذن الموقع غير ممنوح"}
          </Text>
          <Text testID="captain-location-services" style={{ color: reading.servicesEnabled ? theme.successText : theme.warningText }}>
            {reading.servicesEnabled ? "خدمات الموقع مفعّلة" : "خدمات الموقع متوقفة"}
          </Text>
          {!reading.granted ? (
            <Pressable accessibilityRole="button"
              testID={reading.canAskAgain ? "captain-location-request" : "captain-location-settings"}
              onPress={() => void owner.command(reading)} style={actionStyle}>
              <Text style={{ color: theme.interactiveText }}>
                {reading.canAskAgain ? "منح إذن الموقع" : "فتح إعدادات التطبيق لمنح إذن الموقع"}
              </Text>
            </Pressable>
          ) : null}
          {!reading.servicesEnabled ? <Text style={{ color: theme.colorSecondary }}>فعّل خدمات الموقع من إعدادات الجهاز.</Text> : null}
        </>
      )}
      {Platform.OS !== "web" && reading.kind !== "checking" && reading.kind !== "opening" ? (
        <Pressable accessibilityRole="button" testID="captain-location-refresh" onPress={() => void owner.refresh(reading)} style={actionStyle}>
          <Text style={{ color: theme.interactiveText }}>إعادة التحقق</Text>
        </Pressable>
      ) : null}
      <Text style={{ color: theme.colorSecondary, lineHeight: 24 }}>
        هذه حالة إعدادات الجهاز فقط؛ لا تعني تفعيل استقبال الطلبات أو إرسال موقعك.
      </Text>
    </View>
  );
}
