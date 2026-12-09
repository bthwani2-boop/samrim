import { useMobileAppearance } from "@bthwani/expo-experience/appearance";
import * as Location from "expo-location";
import * as React from "react";
import { ActivityIndicator, Platform, Pressable, Text, View } from "react-native";
import MapView, { type MapPressEvent, Marker, PROVIDER_GOOGLE } from "react-native-maps";
import { SafeAreaView } from "react-native-safe-area-context";

import { type AddressLocationVisit, type Coordinate, createAddressLocationSelection } from "./address-location-selection";

const SANAA_REGION = {
  latitude: 15.3694,
  longitude: 44.191,
  latitudeDelta: 0.025,
  longitudeDelta: 0.025,
} as const;

export default function AddressEditor({ initialPin, visit }: Readonly<{ initialPin: Coordinate | null; visit: AddressLocationVisit }>) {
  const { theme } = useMobileAppearance();
  const map = React.useRef<MapView>(null);
  const [model] = React.useState(() => createAddressLocationSelection(initialPin, visit.isCurrent));
  const selection = React.useSyncExternalStore(model.subscribe, model.getSnapshot, model.getSnapshot);
  React.useEffect(() => model.attach(), [model]);

  function chooseOnMap(event: MapPressEvent) {
    const { latitude, longitude } = event.nativeEvent.coordinate;
    model.choose({ latitude, longitude });
  }

  async function locate() {
    const attempt = model.begin("انتهت مهلة تحديد الموقع. حاول مجددًا أو اختر النقطة يدويًا.");
    if (!attempt) return;
    const fail = (message: string) => model.fail(attempt, message);
    try {
      const enabled = await Location.hasServicesEnabledAsync();
      if (!model.isCurrent(attempt)) return;
      if (!enabled) {
        fail("خدمات الموقع متوقفة على الجهاز. فعّلها ثم حاول مجددًا.");
        return;
      }
      const permission = await Location.requestForegroundPermissionsAsync();
      if (!model.isCurrent(attempt)) return;
      if (permission.status !== "granted") {
        fail("لم يتم منح إذن الموقع. يمكنك اختيار النقطة يدويًا على الخريطة.");
        return;
      }
      const result = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
      const pin = { latitude: result.coords.latitude, longitude: result.coords.longitude };
      if (model.resolve(attempt, pin, "تعذر تحديد موقع صالح. اختر النقطة يدويًا.")) {
        map.current?.animateToRegion({ ...pin, latitudeDelta: 0.01, longitudeDelta: 0.01 }, 300);
      }
    } catch {
      fail("تعذر قراءة GPS حاليًا. تحقق من الإذن وإشارة الموقع أو اختر النقطة يدويًا.");
    }
  }

  const pin = selection.kind === "selected" ? selection.pin : null;
  const busy = selection.kind === "locating";
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: theme.background }}>
      <View style={{ flex: 1, padding: 14, gap: 12 }}>
        <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 23, fontWeight: "700" }}>تحديد الموقع</Text>
        <Text style={{ color: theme.colorSecondary }}>
          المس الخريطة لتحديد نقطة، أو استخدم موقع جهازك بعد منح الإذن.
        </Text>
        <MapView
          ref={map}
          testID="address-location-map"
          provider={Platform.OS === "android" ? PROVIDER_GOOGLE : undefined}
          style={{ flex: 1, minHeight: 240, borderRadius: 12 }}
          initialRegion={initialPin ? { ...initialPin, latitudeDelta: 0.025, longitudeDelta: 0.025 } : SANAA_REGION}
          showsUserLocation={false}
          onPress={chooseOnMap}
          accessibilityLabel="خريطة اختيار نقطة العنوان"
        >
          {pin ? <Marker coordinate={pin} /> : null}
        </MapView>
        {pin ? (
          <Text testID="address-location-coordinate" style={{ color: theme.color }} selectable>
            {pin.latitude.toFixed(5)}, {pin.longitude.toFixed(5)}
          </Text>
        ) : <Text style={{ color: theme.colorSecondary }}>لم تُحدّد نقطة بعد.</Text>}
        {selection.kind === "failed" ? (
          <Text accessibilityRole="alert" testID="address-location-error" style={{ color: theme.dangerText }}>
            {selection.message}
          </Text>
        ) : null}
        <Pressable accessibilityRole="button" testID="address-location-request" onPress={() => { void locate(); }}
          disabled={busy} style={{ borderWidth: 1, borderColor: theme.borderColor, backgroundColor: theme.actionSoft, padding: 15, borderRadius: 12, alignItems: "center" }}>
          {busy ? <ActivityIndicator color={theme.interactiveText} /> : <Text style={{ color: theme.interactiveText }}>استخدام موقعي الحالي</Text>}
        </Pressable>
        {pin ? <Pressable accessibilityRole="button" testID="address-location-confirm"
          onPress={() => { const confirmed = model.confirm(selection); if (confirmed) visit.select(confirmed); }}
          style={{ minHeight: 44, padding: 12, backgroundColor: theme.actionSoft }}>
          <Text style={{ color: theme.interactiveText }}>استخدام النقطة المحددة</Text>
        </Pressable> : null}
        <Text style={{ color: theme.colorSecondary }}>
          اختيار النقطة معاينة محلية؛ يتم حفظها فقط من نموذج العنوان بعد التحقق من الحساب.
        </Text>
      </View>
    </SafeAreaView>
  );
}
