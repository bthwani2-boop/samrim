import { bindRouteForeground } from "@bthwani/device-readiness/route-foreground";
import { IdentityClientError } from "@bthwani/identity";
import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import { Link, useFocusEffect } from "expo-router";
import { useCallback, useState, useSyncExternalStore } from "react";
import { AppState, Platform, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import MerchantEntryShell from "../navigation/merchant-entry-shell";
import MerchantWorkspace from "../navigation/merchant-workspace";
import {
  readAdmission,
  readMerchantStanding,
  requestAdmissionCode,
  signOutOfAdmission,
  submitAdmissionCode,
} from "./admission-transport";
import { createMerchantEntryAccess, merchantInstalledRecoveryAvailable, merchantWorkspaceAdmitted } from "./entry-access";

function errorMessage(error: unknown) {
  if (error instanceof IdentityClientError) {
    if (error.code === "PHONE_CHALLENGE_CONSUMED") return "انتهت صلاحية محاولة التحقق. أعد التحقق من الجلسة قبل طلب رمز جديد.";
    if (error.code === "PHONE_CHALLENGE_LIMIT") return error.retryAfterSeconds === undefined
      ? "انتظر قليلًا قبل طلب رمز آخر."
      : `يمكنك طلب رمز جديد بعد ${error.retryAfterSeconds} ثانية.`;
    if (error.code === "UNAUTHORIZED") return "الرمز غير صالح أو انتهت محاولاته. تحقّق منه أو اطلب رمزًا جديدًا.";
    if (error.code === "MERCHANT_NOT_ACTIVE") return "دخول التاجر غير متاح لهذا الحساب. تواصل مع الدعم.";
    if (error.code === "SESSION_BINDING_UNVERIFIED") return "تعذّر إثبات ارتباط الجلسة المحفوظة بخدمة الهوية الحالية.";
    if (error.code === "SIGN_OUT_REQUIRED") return "توجد جلسة سابقة غير مكتملة. استردّها قبل بدء دخول جديد.";
    if (error.code === "MERCHANT_CONTEXT_CHANGED") return "تغيّر سياق الحساب؛ أعد التحقق من الجلسة قبل إغلاقها.";
    if (error.code === "INVALID_REQUEST") return "رفضت خدمة الهوية رقم الاختبار أو رمز التحقق.";
    if (error.code === "OPERATION_RESULT_UNKNOWN") return "تعذّر تأكيد النتيجة. أعد فتح الدخول أو اطلب رمزًا جديدًا.";
  }
  return "تعذّر الاتصال بخدمة تسجيل الدخول. حاول مجددًا.";
}

export default function MerchantIdentityGate({ mode = "login" }: Readonly<{ mode?: "login" | "join" }>) {
  const { theme } = useMobileAppearance();
  const [owner] = useState(() => createMerchantEntryAccess({
    read: readAdmission, standing: readMerchantStanding, requestCode: requestAdmissionCode,
    verify: submitAdmissionCode, leave: signOutOfAdmission,
  }));
  const view = useSyncExternalStore(owner.subscribe, owner.getSnapshot, owner.getServerSnapshot);
  useFocusEffect(useCallback(() => bindRouteForeground(Platform.OS, AppState, owner.open), [owner]));
  const { foreground, enabled, session, standing, busy, entryState, error, standingError, phone, ticket, code } = view;
  const message = error ? errorMessage(error) : "";
  const workspaceVisible = merchantWorkspaceAdmitted(view);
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

  const entry = workspaceVisible ? null : (
    <MerchantEntryShell>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{
        flexGrow: 1, padding: 24, justifyContent: "center", width: "100%", maxWidth: 500, alignSelf: "center",
      }}>
        <View style={{ backgroundColor: theme.surface, padding: 22, gap: 14, borderRadius: 16,
          borderColor: theme.borderColor, borderWidth: 1 }}>
          <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 27, fontWeight: "700" }}>
            {session ? "متاجر حسابك" : mode === "join" ? "الانضمام كتاجر" : "تسجيل الدخول أو الانضمام"}
          </Text>
          {busy ? <Text accessibilityLiveRegion="polite" style={{ color: theme.colorSecondary }}>جارٍ التحقق…</Text> : null}
          {message ? <Text accessibilityRole="alert" style={{ color: theme.warningText }}>{message}</Text> : null}
          {enabled === null && !busy && entryState !== "unbound" && !recoveryAvailable ? button("إعادة المحاولة", refresh) : null}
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
              {button("دخول مساحة التاجر", () => owner.verify(view), busy || !/^\d{6}$/.test(code), true)}
              {button("طلب رمز جديد", () => owner.requestCode(view))}
              {button("تغيير الرقم", () => owner.editPhone(view))}
            </>
          ) : null}
        </View>
      </ScrollView>
    </MerchantEntryShell>
  );

  return (
    <>
      {standing ? (
        <View key={JSON.stringify([standing.session.actorId, standing.value.stores.map(store =>
          JSON.stringify([store.id, store.relation, store.published])).sort((a, b) => a < b ? -1 : a > b ? 1 : 0)])}
          testID="merchant-verified-workspace"
          style={workspaceVisible ? { flex: 1 } : { display: "none" }}
          pointerEvents={workspaceVisible ? "auto" : "none"}
          accessibilityElementsHidden={!workspaceVisible}
          importantForAccessibility={workspaceVisible ? "auto" : "no-hide-descendants"}>
          <MerchantWorkspace access={owner} actorId={standing.session.actorId} stores={standing.value.stores}
            onRefresh={refresh} onSignOut={() => { if (workspaceVisible) owner.signOut(view); }} />
        </View>
      ) : null}
      {entry}
    </>
  );
}
