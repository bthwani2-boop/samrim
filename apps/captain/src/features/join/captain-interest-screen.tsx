import { bindRouteFocus } from "@bthwani/device-readiness/route-foreground";
import type { CaptainPhoneType, CaptainVehicleType } from "@bthwani/dsh";
import { resolveDshBrowserOrigin } from "@bthwani/dsh";
import { useMobileAppearance } from "@bthwani/expo-experience/appearance";
import { createRadioGroup } from "@bthwani/expo-experience/radio-group";
import { Link, useFocusEffect } from "expo-router";
import { useCallback, useState, useSyncExternalStore } from "react";
import { AppState, Platform, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { createCaptainInterestForm } from "./captain-interest-form";

type Choice<T> = Readonly<{ value: T; label: string }>;
const vehicles: readonly Choice<CaptainVehicleType>[] = [
  { value: "MOTORCYCLE", label: "دراجة نارية" },
  { value: "ELECTRIC", label: "دراجة كهربائية" },
  { value: "BICYCLE", label: "دراجة هوائية" },
  { value: "NONE", label: "لا أمتلك دراجة" },
];
const phones: readonly Choice<CaptainPhoneType>[] = [
  { value: "SMART", label: "هاتف ذكي (Android / iPhone)" },
  { value: "BASIC", label: "هاتف عادي" },
  { value: "NONE", label: "لا أمتلك هاتفًا" },
];
const yesNo: readonly Choice<boolean>[] = [
  { value: true, label: "نعم" },
  { value: false, label: "لا" },
];

/** Public contact intake only; DSH owns validation, storage and the receipt. */
export default function CaptainInterestScreen() {
  const { theme } = useMobileAppearance();
  const publicDshOrigin = Platform.OS === "web"
    ? resolveDshBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN)
    : process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_DSH_ORIGIN ?? "";
  const [form] = useState(() => createCaptainInterestForm(publicDshOrigin));
  const reading = useSyncExternalStore(form.subscribe, form.getSnapshot, form.getServerSnapshot);
  const { draft, kind, message, needsPlate, canSubmit, interaction } = reading;
  useFocusEffect(useCallback(() => bindRouteFocus(Platform.OS, AppState, form), [form]));
  const { name, phone, city, district, vehicle, plate, phoneType, experienced, details } = draft;
  const busy = kind === "pending";
  const editable = kind === "editing" && interaction !== null;
  const receipt = kind === "received" || kind === "unknown" ? kind : null;
  const labelStyle = { color: theme.color, fontWeight: "600" as const };
  const fieldStyle = {
    borderWidth: 1, borderColor: theme.borderColor, borderRadius: 10,
    color: theme.color, padding: 12, fontSize: 16, minHeight: 48,
  } as const;

  // One local selection renderer for every enum and boolean field. Native and
  // Web expose the same checked state, including an unanswered plate question.
  function choices<T extends string | boolean>(
    label: string, items: readonly Choice<T>[], current: T | null,
    choose: (value: T) => void, inline = false,
  ) {
    const radio = createRadioGroup({ values: items.map(item => item.value), selected: current, disabled: !editable,
      web: Platform.OS === "web", canSelect: () => form.canEdit(interaction), onSelect: choose });
    return (
      <View style={{ gap: 5 }}>
        <Text style={labelStyle}>{label} *</Text>
        <View accessibilityRole="radiogroup" accessibilityLabel={label}
          style={{ gap: 8, flexDirection: inline ? "row" : "column" }}>
          {items.map(item => {
            const option = radio(item.value);
            const checked = option["aria-checked"];
            return (
              <Pressable key={String(item.value)} {...option} accessibilityLabel={item.label}
                style={{
                  ...(inline ? { flex: 1 } : {}),
                  minHeight: 44, justifyContent: "center", padding: 12,
                  borderWidth: 1, borderRadius: 10,
                  borderColor: checked ? theme.actionBackground : theme.borderColor,
                  backgroundColor: checked ? theme.actionSoft : "transparent",
                }}>
                <Text style={{ color: theme.color, textAlign: inline ? "center" : "auto" }}>
                  {radio.label(item.value, item.label)}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>
    );
  }

  function field(label: string, value: string, change: (value: string) => void,
    kind: "text" | "phone" | "details" = "text") {
    return (
      <View style={{ gap: 5 }}>
        <Text style={labelStyle}>{label}{kind === "details" ? " (اختياري)" : " *"}</Text>
        <TextInput accessibilityLabel={label} style={fieldStyle} value={value}
          onChangeText={change}
          editable={editable}
          {...(kind === "phone" ? { keyboardType: "phone-pad" as const, autoComplete: "tel" as const, placeholder: "77XXXXXXX" } : {})}
          {...(kind === "details" ? { multiline: true } : {})} />
      </View>
    );
  }

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: theme.background }}>
      <ScrollView keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ padding: 20, gap: 15, maxWidth: 560, alignSelf: "center", width: "100%" }}>
        <Link href="/" accessibilityRole="link" style={{ color: theme.interactiveText }}>
          العودة إلى تسجيل الدخول
        </Link>
        <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 26, fontWeight: "700" }}>
          انضم إلى كباتن بثواني
        </Text>
        {receipt ? (
          <View style={{ backgroundColor: theme.surface, padding: 18, borderRadius: 12 }}>
            <Text accessibilityRole="alert"
              testID={receipt === "received" ? "captain-interest-received" : "captain-interest-uncertain"}
              style={{ color: receipt === "received" ? theme.successText : theme.warningText, fontSize: 17 }}>
              {receipt === "received"
                ? "تم استلام بياناتك بنجاح. سيتم التواصل هاتفيًا مع الأشخاص المناسبين عند توفر الفرص."
                : "تعذّر تأكيد استلام البيانات. ربما وصلت بالفعل، ويمكنك العودة إلى تسجيل الدخول."}
            </Text>
          </View>
        ) : kind === "unavailable" ? (
          <Text accessibilityRole="alert" style={{ color: theme.warningText }}>
            استمارة التسجيل غير متاحة في هذه البيئة حاليًا.
          </Text>
        ) : (
          <View style={{ gap: 14 }}>
            <Text style={{ color: theme.colorSecondary }}>
              سجّل بياناتك مرة واحدة. التسجيل لا يعني القبول، وسنتواصل هاتفيًا مع المناسبين فقط.
            </Text>
            {field("الاسم الكامل", name, value => form.setField(interaction, "name", value))}
            {field("رقم الهاتف", phone, value => form.setField(interaction, "phone", value), "phone")}
            {field("المدينة", city, value => form.setField(interaction, "city", value))}
            {field("الحي أو منطقة السكن", district, value => form.setField(interaction, "district", value))}
            {choices("نوع الدراجة", vehicles, vehicle, value => form.setField(interaction, "vehicle", value))}
            {needsPlate ? choices("هل الدراجة مرقمة؟", yesNo, plate, value => form.setField(interaction, "plate", value), true) : null}
            {choices("نوع الهاتف المستخدم", phones, phoneType, value => form.setField(interaction, "phoneType", value))}
            {choices("هل لديك خبرة سابقة بالتوصيل؟", yesNo, experienced, value => form.setField(interaction, "experienced", value), true)}
            {experienced ? field("تفاصيل الخبرة", details, value => form.setField(interaction, "details", value), "details") : null}
            <Text style={{ color: theme.colorSecondary, fontSize: 12 }}>
              يعتمد التعاون على أجر المشوار وفق سياسة بثواني. تستخدم بياناتك لغرض التواصل
              بشأن فرص الانضمام، ويُسمح بالاطلاع عليها للمسؤولين المخولين فقط.
            </Text>
            {message ? <Text accessibilityRole="alert" style={{ color: theme.warningText }}>
              {message === "rate-limited"
                ? "تم تجاوز عدد المحاولات المسموح. حاول لاحقًا."
                : "تعذّر إرسال البيانات. تحقق من الحقول."}
            </Text> : null}
            {!publicDshOrigin ? (
              <Text style={{ color: theme.warningText }}>استمارة التسجيل غير متاحة في هذه البيئة حاليًا.</Text>
            ) : null}
            <Pressable accessibilityRole="button"
              accessibilityState={{ disabled: !canSubmit, busy }}
              disabled={!canSubmit} onPress={() => { void form.submit(reading); }}
              style={{ backgroundColor: theme.actionBackground, padding: 15,
                borderRadius: 12, opacity: canSubmit ? 1 : 0.5, minHeight: 48 }}>
              <Text style={{ color: theme.onAction, fontWeight: "700", textAlign: "center" }}>
                {busy ? "جارٍ الإرسال…" : "إرسال بياناتي"}
              </Text>
            </Pressable>
          </View>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}
