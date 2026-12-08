import { useMobileAppearance } from "@bthwani/expo-experience/appearance";
import { useEffect, useState, useSyncExternalStore } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";

import { type AddressLocationVisit, type Coordinate, createAddressLocationSelection, LOCATION_DEADLINE_MS } from "./address-location-selection";

/** Browser position is a local draft input, not a DSH serviceability decision. */
export default function AddressEditor({ initialPin, visit }: Readonly<{ initialPin: Coordinate | null; visit: AddressLocationVisit }>) {
  const { theme } = useMobileAppearance();
  const [model] = useState(() => createAddressLocationSelection(initialPin, visit.isCurrent));
  const selection = useSyncExternalStore(model.subscribe, model.getSnapshot, model.getSnapshot);
  useEffect(() => model.attach(), [model]);

  function locate() {
    const attempt = model.begin("انتهت مهلة تحديد الموقع. حاول مجددًا أو أدخل الإحداثيات يدويًا.");
    if (!attempt) return;
    const fail = (message: string) => model.fail(attempt, message);
    try {
      if (typeof navigator === "undefined" || !navigator.geolocation) {
        fail("المتصفح لا يدعم تحديد الموقع. يمكنك إدخال الإحداثيات يدويًا.");
        return;
      }
      if (!model.isCurrent(attempt)) return;
      navigator.geolocation.getCurrentPosition(position => {
        const { latitude, longitude } = position.coords;
        model.resolve(attempt, { latitude, longitude }, "تعذّر تحديد نقطة صالحة. أدخل الإحداثيات يدويًا أو حاول مجددًا.");
      }, failure => {
        fail(failure.code === 1
          ? "لم يتم منح إذن الموقع. يمكنك إدخال الإحداثيات يدويًا."
          : "تعذّر تحديد الموقع. تحقق من الاتصال والإذن أو أدخل الإحداثيات يدويًا.");
      }, { maximumAge: 0, timeout: LOCATION_DEADLINE_MS, enableHighAccuracy: true });
    } catch {
      fail("تعذّر الوصول إلى الموقع في هذا المتصفح. أدخل الإحداثيات يدويًا.");
    }
  }

  const pin = selection.kind === "selected" ? selection.pin : null;
  const busy = selection.kind === "locating";
  const button = { minHeight: 44, padding: 12, justifyContent: "center" as const,
    borderRadius: 10, borderWidth: 1, borderColor: theme.borderColor };
  return (
    <View style={{ gap: 10, padding: 12, borderRadius: 12, backgroundColor: theme.surface }}>
      <Text accessibilityRole="header" style={{ color: theme.color, fontWeight: "700" }}>تحديد الموقع</Text>
      <Text style={{ color: theme.colorSecondary }}>يُطلب إذن الموقع عند الضغط فقط. راجع النقطة قبل اعتمادها في نموذج العنوان.</Text>
      <Pressable testID="web-address-location-request" accessibilityRole="button"
        disabled={busy} onPress={locate} style={button}>
        {busy ? <ActivityIndicator color={theme.interactiveText} accessibilityLabel="جارٍ تحديد الموقع" />
          : <Text style={{ color: theme.interactiveText }}>استخدام موقعي الحالي</Text>}
      </Pressable>
      {selection.kind === "failed" ? <Text testID="web-address-location-error" accessibilityRole="alert" style={{ color: theme.dangerText }}>{selection.message}</Text> : null}
      {pin ? (
        <View style={{ gap: 8 }}>
          <Text style={{ color: theme.color }} selectable>{pin.latitude.toFixed(5)}, {pin.longitude.toFixed(5)}</Text>
          <Pressable testID="web-address-location-confirm" accessibilityRole="button"
            onPress={() => { const confirmed = model.confirm(selection); if (confirmed) visit.select(confirmed); }}
            style={{ ...button, backgroundColor: theme.actionSoft }}>
            <Text style={{ color: theme.interactiveText }}>استخدام النقطة المحددة</Text>
          </Pressable>
        </View>
      ) : null}
      <Text style={{ color: theme.colorSecondary }}>لا يتم حفظ الموقع إلا بعد حفظ العنوان لدى DSH.</Text>
    </View>
  );
}
