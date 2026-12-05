import { createDeviceLocationController } from "@bthwani/device-readiness";
import { bindNativeDeviceFocus } from "@bthwani/device-readiness/route-foreground";
import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import * as Location from "expo-location";
import { useFocusEffect } from "expo-router";
import { useCallback, useState, useSyncExternalStore } from "react";
import { AppState, Linking, Platform, Pressable, Text, View } from "react-native";

const locationActions = {
  "request-permission": { id: "captain-location-request", label: "منح إذن الموقع" },
  "permission-settings": { id: "captain-location-settings", label: "فتح إعدادات التطبيق لمنح إذن الموقع" },
  "service-settings": { id: "captain-location-service-settings", label: "فتح إعدادات خدمات الموقع" },
} as const;

/** Device readiness only: no position collection, background tracking or dispatch authority. */
export default function CaptainDeviceLocationReadiness() {
  const { theme } = useMobileAppearance();
  const [owner] = useState(() => createDeviceLocationController({
    getPermission: Location.getForegroundPermissionsAsync,
    getServices: Location.hasServicesEnabledAsync,
    requestPermission: Location.requestForegroundPermissionsAsync,
    openSettings: () => Linking.openSettings(),
    ...(Platform.OS === "android" ? {
      openServicesSettings: () => Linking.sendIntent("android.settings.LOCATION_SOURCE_SETTINGS"),
    } : {}),
  }));
  const reading = useSyncExternalStore(owner.subscribe, owner.getSnapshot, owner.getServerSnapshot);

  const supported = Platform.OS === "android" || Platform.OS === "ios";
  useFocusEffect(useCallback(() => bindNativeDeviceFocus(Platform.OS, AppState, owner), [owner]));

  const actionStyle = { borderWidth: 1, borderColor: theme.borderColor, borderRadius: 10,
    minHeight: 48, justifyContent: "center" as const, paddingHorizontal: 14, alignSelf: "flex-start" as const };
  return (
    <View testID="captain-device-location" style={{ gap: 10, padding: 18, borderWidth: 1,
      borderColor: theme.borderColor, borderRadius: 14, backgroundColor: theme.surface }}>
      <Text accessibilityRole="header" style={{ color: theme.color, fontWeight: "700", fontSize: 18 }}>الموقع على الجهاز</Text>
      {!supported ? (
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
          {reading.action ? (
            <Pressable accessibilityRole="button" testID={locationActions[reading.action].id}
              onPress={() => void owner.command(reading)} style={actionStyle}>
              <Text style={{ color: theme.interactiveText }}>{locationActions[reading.action].label}</Text>
            </Pressable>
          ) : null}
          {!reading.servicesEnabled && reading.action !== "service-settings" ? (
            <Text style={{ color: theme.colorSecondary }}>فعّل خدمات الموقع من إعدادات الجهاز.</Text>
          ) : null}
        </>
      )}
      {supported && reading.kind !== "checking" && reading.kind !== "opening" ? (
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
