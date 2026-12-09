import { createDeviceLocationController } from "@bthwani/device-readiness";
import { bindNativeDeviceFocus } from "@bthwani/device-readiness/route-foreground";
import { useMobileAppearance } from "@bthwani/expo-experience/appearance";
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
  const busy = reading.kind === "checking" || reading.kind === "opening";
  const failed = reading.kind === "unavailable" || reading.kind === "settings-failed";

  return (
    <View testID="captain-device-location" style={{ gap: 10, padding: 16, borderWidth: 1,
      borderColor: theme.borderColor, borderRadius: 14, backgroundColor: theme.surface }}>
      <Text accessibilityRole="header" style={{ color: theme.color, fontWeight: "700", fontSize: 18 }}>جاهزية الموقع</Text>
      {!supported ? (
        <Text style={{ color: theme.colorSecondary }}>تحقق من إعدادات الموقع في تطبيق الهاتف.</Text>
      ) : busy ? (
        <Text accessibilityLiveRegion="polite" style={{ color: theme.colorSecondary }}>جارٍ التحقق من إعدادات الموقع…</Text>
      ) : failed ? (
        <Text accessibilityRole="alert" style={{ color: theme.warningText }}>تعذّر التحقق من الموقع. أعد المحاولة.</Text>
      ) : (
        <>
          <View style={{ gap: 6 }}>
            <Text testID="captain-location-permission" style={{ color: reading.granted ? theme.successText : theme.warningText, fontWeight: "600" }}>
              {reading.granted ? "إذن الموقع متاح" : "إذن الموقع غير ممنوح"}
            </Text>
            <Text testID="captain-location-services" style={{ color: reading.servicesEnabled ? theme.successText : theme.warningText }}>
              {reading.servicesEnabled ? "خدمات الموقع مفعّلة" : "خدمات الموقع متوقفة"}
            </Text>
          </View>
          {!reading.servicesEnabled && reading.action !== "service-settings" ? (
            <Text style={{ color: theme.colorSecondary }}>فعّل خدمات الموقع من إعدادات الجهاز.</Text>
          ) : null}
          {reading.action ? (
            <Pressable accessibilityRole="button" testID={locationActions[reading.action].id}
              onPress={() => void owner.command(reading)}
              style={{ minHeight: 48, justifyContent: "center", paddingHorizontal: 12, paddingVertical: 8,
                borderRadius: 10, backgroundColor: theme.actionBackground }}>
              <Text style={{ color: theme.onAction, fontWeight: "700", textAlign: "center" }}>{locationActions[reading.action].label}</Text>
            </Pressable>
          ) : null}
        </>
      )}
      {supported && !busy ? (
        <Pressable accessibilityRole="button" testID="captain-location-refresh" onPress={() => void owner.refresh(reading)}
          style={{ minHeight: 48, justifyContent: "center", paddingHorizontal: 12, paddingVertical: 8, borderRadius: 10,
            borderWidth: 1, borderColor: theme.borderColor }}>
          <Text style={{ color: theme.interactiveText, fontWeight: "600", textAlign: "center" }}>إعادة التحقق</Text>
        </Pressable>
      ) : null}
      <Text style={{ color: theme.colorSecondary, fontSize: 13 }}>
        التحقق من إعدادات الجهاز لا يرسل موقعك ولا يفعّل استقبال الطلبات.
      </Text>
    </View>
  );
}
