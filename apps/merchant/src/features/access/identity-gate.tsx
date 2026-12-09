import { useMobileAppearance } from "@bthwani/expo-experience/appearance";
import { Link, Redirect } from "expo-router";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import MerchantWorkspace from "../navigation/merchant-workspace";
import type { MerchantSection } from "../navigation/merchant-workspace-model";
import { merchantEntryErrorMessage, merchantInstalledRecoveryAvailable, merchantWorkspaceAdmitted } from "./entry-access";
import { useMerchantAdmission } from "./merchant-admission-provider";

export default function MerchantIdentityGate({ mode = "login", section }: Readonly<{ mode?: "login" | "join"; section?: MerchantSection }>) {
  const { theme } = useMobileAppearance();
  const { owner, view } = useMerchantAdmission();
  const { foreground, enabled, session, standing, busy, entryState, error, standingError, phone, ticket, code } = view;
  const message = merchantEntryErrorMessage(error);
  const workspaceVisible = Boolean(section && merchantWorkspaceAdmitted(view));
  // Initial rendering and uncertain admission render only the public shell. Router
  // redirects only after an owner-confirmed result, never on transient blur.
  const recoveryAvailable = merchantInstalledRecoveryAvailable(view);
  const refresh = () => owner.refresh(view);

  const fieldStyle = {
    color: theme.color, borderColor: theme.borderColor, borderWidth: 1,
    borderRadius: 10, padding: 12, minHeight: 48, fontSize: 17,
  } as const;
  const button = (label: string, onPress: () => void, disabled = busy, primary = false) => (
    <Pressable accessibilityRole="button" disabled={disabled || !foreground} onPress={onPress}
      style={{ borderColor: theme.borderColor, borderWidth: 1, borderRadius: 10,
        padding: 12, minHeight: 48, opacity: disabled || !foreground ? 0.55 : 1,
        backgroundColor: primary ? theme.actionBackground : theme.surface }}>
      <Text style={{ color: primary ? theme.onAction : theme.interactiveText, fontWeight: "700", textAlign: "center" }}>{label}</Text>
    </Pressable>
  );

  if (!section && merchantWorkspaceAdmitted(view)) return <Redirect href="/home" />;
  if (section && foreground && !busy && enabled === true && !session && entryState === "confirmed") return <Redirect href="/" />;

  const entry = workspaceVisible ? null : (
    <SafeAreaView style={{ flex: 1, backgroundColor: theme.background }}>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{
        flexGrow: 1, padding: 24, justifyContent: "center", width: "100%", maxWidth: 500, alignSelf: "center",
      }}>
        <View style={{ backgroundColor: theme.surface, padding: 22, gap: 14, borderRadius: 16,
          borderColor: theme.borderColor, borderWidth: 1 }}>
          <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 27, fontWeight: "700" }}>
            {session ? "متاجر حسابك" : mode === "join" ? "الانضمام كتاجر" : "تسجيل الدخول أو الانضمام"}
          </Text>
          {busy || (enabled === null && !error) ? (
            <Text accessibilityLiveRegion="polite" style={{ color: theme.colorSecondary }}>جارٍ التحقق…</Text>
          ) : null}
          {message ? <Text accessibilityRole="alert" style={{ color: theme.warningText }}>{message}</Text> : null}
          {enabled === null && !busy && error && entryState !== "unbound" && !recoveryAvailable
            ? button("إعادة المحاولة", refresh) : null}
          {enabled === false ? (
            <>
              <Text accessibilityRole="alert" style={{ color: theme.warningText }}>تعذّر تهيئة الاتصال بخدمة الهوية في هذه البيئة.</Text>
              {button("إعادة التحقق من تسجيل الدخول", refresh)}
            </>
          ) : null}
          {enabled && session ? (
            <>
              {!busy ? <Text testID="merchant-admission-verified" style={{ color: theme.color }}>
                تم التحقق من جلسة التاجر عبر Identity. تحتاج إدارة المتجر إلى صلاحية منفصلة من DSH.
              </Text> : null}
              {standingError ? <>
                <Text accessibilityRole="alert" style={{ color: theme.warningText }}>تعذّر تأكيد صلاحيات المتاجر لدى DSH. حاول مرة أخرى.</Text>
                {button("إعادة التحقق من المتاجر", refresh)}
              </> : null}
              {button("تسجيل الخروج", () => owner.signOut(view))}
            </>
          ) : null}
          {!session && entryState === "unbound" ? (
            <>
              <Text accessibilityRole="alert" style={{ color: theme.warningText }}>
                استعد بيئة الهوية الأصلية أو اطلب استرداد الجلسة من مسؤول الهوية. لا تُرسل الاعتمادات غير الموثقة إلى مالك آخر.
              </Text>
              {button("إعادة التحقق من الجلسة", refresh)}
            </>
          ) : null}
          {recoveryAvailable ? (
            <>
              <Text accessibilityRole="alert" style={{ color: theme.warningText }}>
                تعذّر تأكيد حالة الجلسة الحالية. لن يبدأ دخول جديد قبل إعادة التحقق أو إغلاق الجلسة.
              </Text>
              {button("إعادة التحقق من الجلسة", refresh)}
              {button("استرداد وإغلاق الجلسة غير المؤكدة", () => owner.signOut(view))}
            </>
          ) : null}
          {enabled && !session && entryState === "confirmed" && !ticket ? (
            <>
              <Text style={{ color: theme.colorSecondary }}>
                {mode === "join"
                  ? "للانضمام، تحقق أولًا من رقم الاختبار اليمني، ثم أكمل تسجيل متجرك غير المنشور لدى DSH. يصل الرمز إلى Mailpit."
                  : "أدخل رقم الاختبار اليمني المسموح به. رمز التحقق يصل إلى Mailpit."}
              </Text>
              <TextInput accessibilityLabel="رقم هاتف الاختبار" value={phone} onChangeText={value => owner.setPhone(view, value)}
                placeholder="مثال: 770000001" keyboardType="phone-pad" autoComplete="tel" editable={foreground && !busy}
                maxLength={13} style={fieldStyle} />
              {button("إرسال رمز التحقق", () => owner.requestCode(view), busy, true)}
              {mode === "join" ? (
                <Link href="/" asChild>
                  <Pressable accessibilityRole="link" style={{ minHeight: 44, justifyContent: "center" }}>
                    <Text style={{ color: theme.interactiveText, fontWeight: "600", textAlign: "center" }}>
                      العودة إلى تسجيل الدخول
                    </Text>
                  </Pressable>
                </Link>
              ) : (
                <Link href="/apply" asChild>
                  <Pressable accessibilityRole="link" style={{ minHeight: 44, justifyContent: "center" }}>
                    <Text style={{ color: theme.interactiveText, fontWeight: "600", textAlign: "center" }}>
                      ليس لديك متجر؟ انضم كتاجر
                    </Text>
                  </Pressable>
                </Link>
              )}
            </>
          ) : null}
          {enabled && !session && entryState === "confirmed" && ticket ? (
            <>
              <Text style={{ color: theme.color }}>أدخل الرمز المكوّن من ستة أرقام.</Text>
              <TextInput accessibilityLabel="رمز التحقق" value={code} onChangeText={value => owner.setCode(view, value)}
                keyboardType="number-pad" autoComplete="one-time-code" editable={foreground && !busy} maxLength={6} style={fieldStyle} />
              {button("دخول مساحة التاجر", () => owner.verify(view), busy, true)}
              {button("طلب رمز جديد", () => owner.requestCode(view))}
              {button("تغيير الرقم", () => owner.editPhone(view))}
            </>
          ) : null}
        </View>
      </ScrollView>
    </SafeAreaView>
  );

  return (
    <>
      {section && standing ? (
        <View key={JSON.stringify([standing.session.actorId, standing.session.familyId, standing.value.stores.map(store =>
          JSON.stringify([store.id, store.relation, store.published])).sort((a, b) => a < b ? -1 : a > b ? 1 : 0)])}
          testID="merchant-verified-workspace"
          style={workspaceVisible ? { flex: 1 } : { display: "none" }}
          pointerEvents={workspaceVisible ? "auto" : "none"}
          accessibilityElementsHidden={!workspaceVisible}
          importantForAccessibility={workspaceVisible ? "auto" : "no-hide-descendants"}>
          <MerchantWorkspace section={section} access={owner} actorId={standing.session.actorId} stores={standing.value.stores}
            onRefresh={refresh} onSignOut={() => { if (workspaceVisible) owner.signOut(view); }} />
        </View>
      ) : null}
      {entry}
    </>
  );
}
