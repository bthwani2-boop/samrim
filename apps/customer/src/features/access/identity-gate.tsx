import { bindRouteForeground } from "@bthwani/device-readiness/route-foreground";
import { createIdentityExpiryClock, IdentityClientError, identitySessionExpiryMilliseconds, isIdentityPhoneCode, normalizeYemeniMobile, type VerifiedIdentitySession } from "@bthwani/identity";
import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import { Link, useFocusEffect, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, Platform, Pressable, SafeAreaView, ScrollView, Text, TextInput, View } from "react-native";
import type { BrowseParams } from "../location/serviceability";
import { customerAuthDestination } from "./auth-return-path";
import {
  readCustomerAdmission,
  requestCustomerCode,
  signOutCustomer,
  verifyCustomerCode,
} from "./customer-session-transport";
import { scheduleCustomerEvidenceExpiry } from "./presentation-expiry";

const identityUnavailableMessage = "تعذّر تأكيد الهوية لدى الخدمة. حاول مجددًا.";

function friendlyError(error: unknown): string {
  if (error instanceof IdentityClientError) {
    if (error.code === "PHONE_CHALLENGE_LIMIT") return error.retryAfterSeconds === undefined
      ? "انتظر قليلًا قبل طلب رمز آخر."
      : `يمكنك طلب رمز جديد بعد ${error.retryAfterSeconds} ثانية.`;
    if (error.code === "UNAUTHORIZED") return "الرمز غير صالح أو انتهت صلاحية المحاولة.";
    if (error.code === "SIGN_OUT_REQUIRED") return "سجّل الخروج قبل تبديل الحساب.";
    if (error.code === "CUSTOMER_CONTEXT_CHANGED") return "تغيّر سياق الحساب؛ أعد التحقق قبل تسجيل الخروج.";
    if (error.code === "INVALID_REQUEST") return "تحقّق من صيغة الرقم أو الرمز.";
    if (error.code === "OPERATION_RESULT_UNKNOWN") return "تعذّر تأكيد النتيجة؛ أعد قراءة الجلسة قبل إعادة المحاولة.";
  }
  return identityUnavailableMessage;
}

/** Customer's synthetic first-factor prerequisite, never a Merchant/Captain/Operator grant. */
export default function CustomerIdentityGate() {
  const { theme } = useMobileAppearance();
  const { returnTo, storeId, offer, ...browse } = useLocalSearchParams<BrowseParams & {
    returnTo?: string | string[]; storeId?: string | string[]; offer?: string | string[];
  }>();
  const destination = customerAuthDestination(returnTo, storeId, offer, browse);
  const [now] = useState(createIdentityExpiryClock);
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [session, setSession] = useState<VerifiedIdentitySession | null>(null);
  const [phone, setPhone] = useState("");
  const phoneNumber = normalizeYemeniMobile(phone);
  const [ticket, setTicket] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const active = useRef<AbortController | null>(null);
  const foreground = useRef<() => boolean>(() => false);

  const conceal = useCallback(() => {
    setSession(null);
    // An unresolved owner decision is not evidence of a signed-out session.
    setEnabled(null);
  }, []);

  const invalidate = useCallback(() => {
    active.current?.abort();
    active.current = null;
    setBusy(false);
    conceal();
  }, [conceal]);

  const run = useCallback(async (operation: (signal: AbortSignal) => Promise<void>, releaseReadOnTimeout = false) => {
    if (!foreground.current() || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setMessage("");
    const timeout = setTimeout(() => {
      controller.abort();
      if (active.current === controller) {
        conceal();
        // A read may release its UI slot; dispatched credential operations
        // remain serialized by the native or browser session transport.
        if (releaseReadOnTimeout) {
          active.current = null;
          setMessage(identityUnavailableMessage);
          setBusy(false);
        }
      }
    }, 20000);
    try {
      await operation(controller.signal);
    } catch (error) {
      if (active.current === controller && foreground.current()) {
        if (controller.signal.aborted ||
          (error instanceof IdentityClientError && error.code === "OPERATION_RESULT_UNKNOWN")) conceal();
        setMessage(friendlyError(error));
      }
    } finally {
      clearTimeout(timeout);
      if (active.current === controller) {
        active.current = null;
        setBusy(false);
      }
    }
  }, [conceal]);

  const refresh = useCallback((silent = false) => {
    void run(async signal => {
      if (!silent) conceal();
      try {
        const state = await readCustomerAdmission(signal);
        if (signal.aborted || !foreground.current()) return;
        const expiry = identitySessionExpiryMilliseconds(state.session?.sessionExpiresAt);
        if (state.session && (expiry === null || expiry <= now())) {
          conceal();
          throw new IdentityClientError(0, "OWNER_RESPONSE_STALE");
        }
        setEnabled(state.enabled);
        setSession(state.enabled ? state.session : null);
        if (state.session) {
          setTicket("");
          setCode("");
          setPhone("");
        }
      } catch (error) {
        if (!signal.aborted) conceal();
        throw error;
      }
    }, true);
  }, [run, conceal, now]);

  useFocusEffect(useCallback(() => bindRouteForeground(Platform.OS, AppState, isActive => {
    foreground.current = isActive;
    return {
      sync: () => refresh(),
      hide: () => {
        invalidate();
        setMessage("");
      },
      stop: () => {
        invalidate();
        setTicket("");
        setCode("");
        setPhone("");
        setMessage("");
      },
    };
  }), [refresh, invalidate]));

  useEffect(() => {
    if (!session && enabled !== null) return;
    const cancelExpiry = session ? scheduleCustomerEvidenceExpiry(now, identitySessionExpiryMilliseconds(session.sessionExpiresAt) ?? 0, () => {
      // A pending owner response must not extend an expired grant.
      invalidate();
      refresh();
    }) : undefined;
    const revalidate = setInterval(() => {
      if (foreground.current()) refresh(true);
    }, 30_000);
    return () => {
      cancelExpiry?.();
      clearInterval(revalidate);
    };
  }, [refresh, invalidate, session, enabled, now]);

  const requestCode = () => void run(async signal => {
    if (!phoneNumber) return;
    const next = await requestCustomerCode(phoneNumber, signal);
    if (!signal.aborted && foreground.current()) {
      setTicket(next);
      setCode("");
    }
  });
  const verify = () => void run(async signal => {
    if (!isIdentityPhoneCode(code)) return;
    const next = await verifyCustomerCode(ticket, code, signal);
    if (signal.aborted || !foreground.current()) return;
    const expiry = identitySessionExpiryMilliseconds(next.sessionExpiresAt);
    if (next.role !== "customer" || expiry === null || expiry <= now()) {
      throw new IdentityClientError(502, "OPERATION_RESULT_UNKNOWN");
    }
    setSession(next);
    setTicket("");
    setCode("");
    setPhone("");
  });
  const signOut = () => {
    if (!session || !foreground.current() || (identitySessionExpiryMilliseconds(session.sessionExpiresAt) ?? 0) <= now()) return;
    const expectedActorId = session.actorId;
    const expectedFamilyId = "familyId" in session && typeof session.familyId === "string" ? session.familyId : undefined;
    void run(async signal => {
      conceal();
      await signOutCustomer(signal, expectedActorId, expectedFamilyId);
      if (!signal.aborted && foreground.current()) {
        setEnabled(true);
        setTicket("");
        setCode("");
        setPhone("");
      }
    });
  };

  const waitingForIdentity = !session && (busy || (enabled === null && !message));
  const identityConfirmed = Boolean(enabled && session && foreground.current() &&
    (identitySessionExpiryMilliseconds(session.sessionExpiresAt) ?? 0) > now());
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
          {enabled === null && !busy && message ? button("إعادة التحقق", () => refresh()) : null}
          {enabled === false ? <Text accessibilityRole="alert" style={{ color: theme.warningText }}>
            تسجيل الدخول غير متاح في هذه البيئة.
          </Text> : null}
          {identityConfirmed ? (
            <>
              {destination !== "/" ? (
                <Link href={destination} replace style={{ color: theme.interactiveText, fontSize: 17,
                  minHeight: 44, textAlign: "center", paddingVertical: 12 }}>
                  {destination === "/wallet" ? "متابعة إلى المحفظة" : "متابعة إلى القسم المطلوب"}
                </Link>
              ) : null}
              {button("تسجيل الخروج", signOut)}
            </>
          ) : null}
          {enabled && !session && !ticket ? (
            <>
              <Text style={{ color: theme.colorSecondary }}>
                هذه تجربة معزولة؛ استخدم رقم الهاتف الاختباري المخصص فقط.
              </Text>
              <TextInput accessibilityLabel="رقم هاتف الاختبار" value={phone} onChangeText={setPhone}
                keyboardType="phone-pad" autoComplete="tel" editable={!busy} maxLength={13} style={field} />
              {button("إرسال رمز التحقق", requestCode, busy || !phoneNumber)}
            </>
          ) : null}
          {enabled && !session && ticket ? (
            <>
              <Text style={{ color: theme.color }}>أدخل رمز التحقق المكوّن من ستة أرقام.</Text>
              <TextInput accessibilityLabel="رمز التحقق" value={code} onChangeText={setCode}
                keyboardType="number-pad" autoComplete="one-time-code" editable={!busy} maxLength={6}
                style={field} />
              {button("تأكيد الهوية", verify, busy || !isIdentityPhoneCode(code))}
              {button("طلب رمز جديد", requestCode)}
              {button("تغيير الرقم", () => { setTicket(""); setCode(""); setMessage(""); })}
            </>
          ) : null}
        </View>
        <Link href="/" style={{ color: theme.interactiveText, fontSize: 17 }}>العودة للرئيسية</Link>
      </ScrollView>
    </SafeAreaView>
  );
}
