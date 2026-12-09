import { bindRouteForeground } from "@bthwani/device-readiness/route-foreground";
import { useMobileAppearance } from "@bthwani/expo-experience/appearance";
import { isIdentityPhoneCode, normalizeYemeniMobile } from "@bthwani/identity";
import { Link, useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { AppState, Platform, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import type { BrowseParams } from "../stores/store-browse";
import { customerAuthDestination } from "./auth-return-path";
import { readCustomerAdmission, requestCustomerCode, signOutCustomer, verifyCustomerCode } from "./customer-session-transport";
import { createCustomerIdentityGate, emptyIdentityGate } from "./identity-gate-controller";

const transport = { read: readCustomerAdmission, request: requestCustomerCode, verify: verifyCustomerCode, leave: signOutCustomer };

/** Customer's synthetic first-factor prerequisite, never a Merchant/Captain/Operator grant. */
export default function CustomerIdentityGate({ account = false, children }: { account?: boolean; children?: ReactNode } = {}) {
  const { theme } = useMobileAppearance();
  const router = useRouter();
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
  // Recheck the live foreground grant at the actual navigation boundary.
  useEffect(() => {
    if (!account && !busy && lifecycle.current === owner && owner?.confirmed(displayed)) {
      router.replace(destination);
    }
  }, [account, busy, destination, displayed, owner, router]);

  const field = { color: theme.color, borderColor: theme.borderColor,
    borderWidth: 1, borderRadius: 10, padding: 12, minHeight: 48, fontSize: 17 } as const;
  const button = (title: string, onPress: () => void, disabled = busy) => (
    <Pressable accessibilityRole="button" disabled={disabled} onPress={onPress}
      style={{ borderColor: theme.borderColor, borderWidth: 1, borderRadius: 10,
        padding: 12, minHeight: 48, opacity: disabled ? 0.55 : 1 }}>
      <Text style={{ color: theme.interactiveText, fontWeight: "700", textAlign: "center" }}>{title}</Text>
    </Pressable>
  );
  if (account) {
    return (
      <View style={{ gap: 8 }}>
        {message ? <Text accessibilityRole="alert" style={{ color: theme.warningText }}>{message}</Text> : null}
        {identityConfirmed ? button("تسجيل الخروج", () => owner?.signOut(displayed))
          : waitingForIdentity ? <Text accessibilityLiveRegion="polite" style={{ color: theme.colorSecondary }}>جارٍ التحقق…</Text>
          : enabled === true && !session ? button("تسجيل الدخول", () => router.push({ pathname: "/login", params: { returnTo: "/account" } }), false)
          : enabled === null && message ? button("إعادة التحقق", () => owner?.refresh(displayed))
          : enabled === false ? <Text style={{ color: theme.warningText }}>تسجيل الدخول غير متاح في هذه البيئة.</Text> : null}
        {identityConfirmed && session ? <View key={JSON.stringify([session.actorId, session.familyId])}>{children}</View> : null}
      </View>
    );
  }
  if (identityConfirmed) return null;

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
            {waitingForIdentity ? <Text accessibilityLiveRegion="polite" style={{ color: theme.colorSecondary, marginTop: 14 }}>جارٍ التحقق…</Text> : null}
          </View>
          {message ? <Text accessibilityRole="alert" style={{ color: theme.warningText }}>{message}</Text> : null}
          {enabled === null && !busy && message ? button("إعادة التحقق", () => owner?.refresh(displayed)) : null}
          {enabled === false ? <Text accessibilityRole="alert" style={{ color: theme.warningText }}>
            تسجيل الدخول غير متاح في هذه البيئة.
          </Text> : null}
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
