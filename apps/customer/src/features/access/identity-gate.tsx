import { bindRouteForeground } from "@bthwani/device-readiness/route-foreground";
import { isIdentityPhoneCode, normalizeYemeniMobile } from "@bthwani/identity";
import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import { Link, useFocusEffect, useLocalSearchParams } from "expo-router";
import { useCallback, useRef, useState } from "react";
import { AppState, Platform, Pressable, SafeAreaView, ScrollView, Text, TextInput, View } from "react-native";
import type { BrowseParams } from "../stores/store-browse";
import { customerAuthDestination } from "./auth-return-path";
import { readCustomerAdmission, requestCustomerCode, signOutCustomer, verifyCustomerCode } from "./customer-session-transport";
import { createCustomerIdentityGate, emptyIdentityGate } from "./identity-gate-controller";

const transport = { read: readCustomerAdmission, request: requestCustomerCode, verify: verifyCustomerCode, leave: signOutCustomer };

/** Customer's synthetic first-factor prerequisite, never a Merchant/Captain/Operator grant. */
export default function CustomerIdentityGate() {
  const { theme } = useMobileAppearance();
  const { returnTo, storeId, offer, ...browse } = useLocalSearchParams<BrowseParams & {
    returnTo?: string | string[]; storeId?: string | string[]; offer?: string | string[];
  }>();
  const destination = customerAuthDestination(returnTo, storeId, offer, browse);
  const [view, setView] = useState(emptyIdentityGate);
  const lifecycle = useRef<ReturnType<typeof createCustomerIdentityGate> | null>(null);
  useFocusEffect(useCallback(() => bindRouteForeground(Platform.OS, AppState, active => {
    const owner = createCustomerIdentityGate(active, transport, next => {
      if (lifecycle.current === owner) setView(next);
    });
    lifecycle.current = owner;
    return { sync: owner.sync, hide: owner.hide, stop() {
      if (lifecycle.current === owner) {
        lifecycle.current = null;
        setView(emptyIdentityGate);
      }
      owner.stop();
    } };
  }), []));
  const owner = lifecycle.current;
  const displayed = owner?.visible(view) ?? emptyIdentityGate;
  const { enabled, session, phone, ticket, code, busy, message } = displayed;
  const phoneNumber = normalizeYemeniMobile(phone);
  const waitingForIdentity = !session && (busy || (enabled === null && !message));
  const identityConfirmed = owner?.confirmed(displayed) === true;

  const field = { color: theme.color, borderColor: theme.borderColor,
    borderWidth: 1, borderRadius: 10, padding: 12, minHeight: 48, fontSize: 17 } as const;
  const button = (title: string, onPress: () => void, disabled = busy) => (
    <Pressable accessibilityRole="button" disabled={disabled} onPress={onPress}
      style={{ borderColor: theme.borderColor, borderWidth: 1, borderRadius: 10,
        padding: 12, minHeight: 48, opacity: disabled ? 0.55 : 1 }}>
      <Text style={{ color: theme.interactiveText, fontWeight: "700", textAlign: "center" }}>{title}</Text>
    </Pressable>
  );
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: theme.background }}>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{
        padding: 24, gap: 12, justifyContent: "center", flexGrow: 1, width: "100%",
        maxWidth: 520, alignSelf: "center",
      }}>
        <View style={{ borderRadius: 16, borderWidth: 1, borderColor: theme.borderColor,
          padding: 20, backgroundColor: theme.surface, gap: 14 }}>
          <Text style={{ fontSize: 17, fontWeight: "700", color: theme.interactiveText }}>بثواني</Text>
          <View>
            <Text accessibilityRole="header" style={{ fontSize: 23, fontWeight: "700", color: theme.color }}>
              التحقق من حساب العميل
            </Text>
            <View accessibilityLiveRegion="polite" style={waitingForIdentity || identityConfirmed ? { marginTop: 14 } : undefined}>
              {waitingForIdentity ? <Text style={{ color: theme.colorSecondary }}>جارٍ التحقق…</Text>
                : identityConfirmed ? <Text testID="customer-identity-verified" style={{ color: theme.color }}>
                  تم التحقق من جلسة العميل عبر Identity. لا تمنح هذه الجلسة صلاحيات تاجر أو كابتن أو مشغّل.
                </Text> : null}
            </View>
          </View>
          {message ? <Text accessibilityRole="alert" style={{ color: theme.warningText }}>{message}</Text> : null}
          {enabled === null && !busy && message ? button("إعادة التحقق", () => owner?.refresh(displayed)) : null}
          {enabled === false ? <Text accessibilityRole="alert" style={{ color: theme.warningText }}>
            تسجيل الدخول غير متاح في هذه البيئة.
          </Text> : null}
          {identityConfirmed ? (
            <>
              {destination !== "/" ? (
                <Link href={destination} replace onPress={event => { if (!owner?.confirmed(displayed)) event.preventDefault(); }} style={{ color: theme.interactiveText, fontSize: 17,
                  minHeight: 44, textAlign: "center", paddingVertical: 12 }}>
                  {destination === "/wallet" ? "متابعة إلى المحفظة" : "متابعة إلى القسم المطلوب"}
                </Link>
              ) : null}
              {button("تسجيل الخروج", () => owner?.signOut(displayed))}
            </>
          ) : null}
          {enabled && !session && !ticket ? (
            <>
              <Text style={{ color: theme.colorSecondary }}>
                هذه تجربة معزولة؛ استخدم رقم الهاتف الاختباري المخصص فقط.
              </Text>
              <TextInput accessibilityLabel="رقم هاتف الاختبار" value={phone} onChangeText={value => owner?.setPhone(value)}
                keyboardType="phone-pad" autoComplete="tel" editable={!busy} maxLength={13} style={field} />
              {button("إرسال رمز التحقق", () => owner?.requestCode(displayed), busy || !phoneNumber)}
            </>
          ) : null}
          {enabled && !session && ticket ? (
            <>
              <Text style={{ color: theme.color }}>أدخل رمز التحقق المكوّن من ستة أرقام.</Text>
              <TextInput accessibilityLabel="رمز التحقق" value={code} onChangeText={value => owner?.setCode(value)}
                keyboardType="number-pad" autoComplete="one-time-code" editable={!busy} maxLength={6}
                style={field} />
              {button("تأكيد الهوية", () => owner?.verify(displayed), busy || !isIdentityPhoneCode(code))}
              {button("طلب رمز جديد", () => owner?.requestCode(displayed))}
              {button("تغيير الرقم", () => owner?.changePhone(displayed))}
            </>
          ) : null}
        </View>
        <Link href="/" style={{ color: theme.interactiveText, fontSize: 17 }}>العودة للرئيسية</Link>
      </ScrollView>
    </SafeAreaView>
  );
}
