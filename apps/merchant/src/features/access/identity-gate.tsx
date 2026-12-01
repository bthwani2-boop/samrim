import { type MerchantDSHStanding, MerchantStandingError } from "@bthwani/dsh";
import { IdentityClientError, normalizeYemeniMobile, type VerifiedIdentitySession } from "@bthwani/identity";
import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import { Link } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import MerchantEntryShell from "../navigation/merchant-entry-shell";
import MerchantWorkspace from "../navigation/merchant-workspace";
import {
  readAdmission,
  readMerchantStanding,
  requestAdmissionCode,
  signOutOfAdmission,
  submitAdmissionCode,
} from "./admission-transport";

function errorMessage(error: unknown) {
  if (error instanceof IdentityClientError) {
    if (error.code === "PHONE_CHALLENGE_LIMIT") return "انتظر قليلًا قبل طلب رمز آخر.";
    if (error.code === "UNAUTHORIZED") return "الرمز غير صالح أو انتهت محاولاته. تحقّق منه أو اطلب رمزًا جديدًا.";
    if (error.code === "MERCHANT_NOT_ACTIVE") return "دخول التاجر غير متاح لهذا الحساب. تواصل مع الدعم.";
    if (error.code === "SIGN_OUT_REQUIRED") return "توجد جلسة مفتوحة. سجّل الخروج قبل تبديل الحساب.";
    if (error.code === "MERCHANT_CONTEXT_CHANGED") return "تغيّر سياق الحساب؛ أعد التحقق من الجلسة قبل إغلاقها.";
    if (error.code === "INVALID_REQUEST") return "رفضت خدمة الهوية رقم الاختبار أو رمز التحقق.";
    if (error.code === "OPERATION_RESULT_UNKNOWN") return "تعذّر تأكيد النتيجة. أعد فتح الدخول أو اطلب رمزًا جديدًا.";
  }
  return "تعذّر الاتصال بخدمة تسجيل الدخول. حاول مجددًا.";
}

export default function MerchantIdentityGate({ mode = "login" }: Readonly<{ mode?: "login" | "join" }>) {
  const { theme } = useMobileAppearance();
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [session, setSession] = useState<VerifiedIdentitySession | null>(null);
  const [entryUncertain, setEntryUncertain] = useState(false);
  const [standing, setStanding] = useState<{ session: VerifiedIdentitySession; value: MerchantDSHStanding } | null>(null);
  const [standingError, setStandingError] = useState("");
  const [standingLoading, setStandingLoading] = useState(false);
  const [silentChecking, setSilentChecking] = useState(false);
  const [phone, setPhone] = useState("");
  const phoneNumber = normalizeYemeniMobile(phone);
  const [ticket, setTicket] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const action = useRef<AbortController | null>(null);
  const standingRequest = useRef<AbortController | null>(null);

  const run = useCallback(async (operation: (signal: AbortSignal) => Promise<void>, onTimeout?: () => void) => {
    if (action.current) return;
    const controller = new AbortController();
    action.current = controller;
    setBusy(true);
    setMessage("");
    const timeout = setTimeout(() => {
      controller.abort();
      if (action.current === controller && onTimeout) {
        // Revalidation may stall even after abort. Release only its UI slot;
        // the session transport retains ownership of pending credential work.
        onTimeout();
        action.current = null;
        setBusy(false);
      }
    }, 20000);
    try {
      await operation(controller.signal);
    } catch (error) {
      if (action.current === controller) setMessage(errorMessage(error));
    } finally {
      clearTimeout(timeout);
      if (action.current === controller) {
        action.current = null;
        setBusy(false);
      }
    }
  }, []);

  const refresh = useCallback((silent = false) => {
    if (silent === true && standingRequest.current) return;
    const conceal = () => {
      setSilentChecking(false);
      setSession(null);
      // An interrupted or timed-out owner read cannot establish that no session exists.
      setEntryUncertain(true);
    };
    void run(async signal => {
      if (silent === true) setSilentChecking(true);
      else {
        standingRequest.current?.abort();
        standingRequest.current = null;
        conceal();
      }
      try {
        const state = await readAdmission(signal);
        if (signal.aborted) return;
        setEntryUncertain(false);
        setEnabled(state.enabled);
        const verified = state.enabled ? state.session : null;
        if (!verified) setSilentChecking(false);
        setStanding(previous => {
          // Keep the same actor's tree mounted but concealed on renewed expiry
          // until its current DSH standing is confirmed. Never retain another actor.
          if (verified && previous?.session.actorId === verified.actorId) return previous;
          return null;
        });
        // A fresh Identity decision always requires a fresh DSH scope read.
        setSession(verified ? { ...verified } : null);
      } catch (error) {
        if (!signal.aborted) conceal();
        throw error;
      }
    }, conceal);
  }, [run]);

  useEffect(() => {
    refresh();
    const listener = AppState.addEventListener("change", state => {
      if (state !== "active") {
        // Revoke visibility of private Store data while backgrounded. A pending
        // owner response cannot reauthorize a session after this transition.
        action.current?.abort();
        action.current = null;
        standingRequest.current?.abort();
        standingRequest.current = null;
        setSilentChecking(false);
        setBusy(false);
        setSession(null);
        setEntryUncertain(true);
        return;
      }
      refresh();
    });
    return () => {
      listener.remove();
      action.current?.abort();
      action.current = null;
      standingRequest.current?.abort();
      standingRequest.current = null;
    };
  }, [refresh]);

  useEffect(() => {
    setStandingError("");
    if (!session) {
      setStandingLoading(false);
      return;
    }
    const controller = new AbortController();
    standingRequest.current = controller;
    setStandingLoading(true);
    const deadline = setTimeout(() => {
      if (standingRequest.current !== controller) return;
      controller.abort();
      standingRequest.current = null;
      setStanding(null);
      setSilentChecking(false);
      setStandingLoading(false);
      setStandingError("تعذّر تأكيد صلاحيات المتاجر لدى DSH. حاول مرة أخرى.");
    }, 20000);
    void readMerchantStanding(controller.signal, session.actorId).then(current => {
      if (controller.signal.aborted) return;
      if (Date.parse(session.sessionExpiresAt) <= Date.now()) {
        setSession(null);
        setEntryUncertain(true);
        return;
      }
      if (current.actorId !== session.actorId) {
        throw new MerchantStandingError(502, "OWNER_RESPONSE_INVALID");
      }
      setStanding({ session, value: current });
    }).catch(error => {
      if (controller.signal.aborted) return;
      if (error instanceof IdentityClientError && (error.status === 401 || error.status === 403)) {
        setSession(null);
        setStanding(null);
        setMessage("انتهت صلاحية جلسة التاجر. يرجى تسجيل الدخول مجددًا.");
        return;
      }
      setStanding(null);
      setStandingError("تعذّر تأكيد صلاحيات المتاجر لدى DSH. حاول مرة أخرى.");
    }).finally(() => {
      clearTimeout(deadline);
      if (standingRequest.current === controller) {
        standingRequest.current = null;
        setSilentChecking(false);
        setStandingLoading(false);
      }
    });
    return () => {
      clearTimeout(deadline);
      controller.abort();
      if (standingRequest.current === controller) standingRequest.current = null;
    };
  }, [session]);

  useEffect(() => {
    if (!session && enabled !== null && !entryUncertain) return;
    const timeout = session ? setTimeout(() => {
      setSilentChecking(false);
      setSession(null);
      setEntryUncertain(true);
      standingRequest.current?.abort();
      standingRequest.current = null;
      refresh();
    }, Math.max(0, Date.parse(session.sessionExpiresAt) - Date.now())) : undefined;
    const refreshTimer = setInterval(() => {
      if (AppState.currentState === "active") refresh(true);
    }, 30_000);
    return () => {
      clearTimeout(timeout);
      clearInterval(refreshTimer);
    };
  }, [refresh, session, enabled, entryUncertain]);

  function requestCode() {
    if (!phoneNumber) {
      setMessage("اكتب رقم الهاتف اليمني للاختبار، مثل 770000001.");
      return;
    }
    void run(async signal => {
      const nextTicket = await requestAdmissionCode(phoneNumber, signal);
      if (!signal.aborted) {
        setTicket(nextTicket);
        setCode("");
      }
    });
  }

  function signIn() {
    void run(async signal => {
      const admitted = await submitAdmissionCode(ticket, code, signal);
      if (!signal.aborted) {
        setSession(admitted);
        setPhone("");
        setTicket("");
        setCode("");
      }
    });
  }

  function signOut(expectedActorId: string | null) {
    // An unidentified installed-session recovery is a distinct explicit action.
    if (expectedActorId === null && (!entryUncertain || session)) return;
    // Explicit logout must not be lost behind a non-interactive poll.
    if (silentChecking) {
      action.current?.abort();
      action.current = null;
    }
    void run(async signal => {
      standingRequest.current?.abort();
      standingRequest.current = null;
      setSilentChecking(false);
      setSession(null);
      setStanding(null);
      setEntryUncertain(true);
      await signOutOfAdmission(signal, expectedActorId);
      if (!signal.aborted) {
        setEntryUncertain(false);
      }
    });
  }

  const workspaceVisible = Boolean(enabled && session && standing &&
    Date.parse(session.sessionExpiresAt) > Date.now() &&
    ((!busy && standing.session === session) ||
      (silentChecking && standing.session.actorId === session.actorId &&
        standing.session.sessionExpiresAt === session.sessionExpiresAt)));

  const fieldStyle = {
    color: theme.color, borderColor: theme.borderColor, borderWidth: 1,
    borderRadius: 10, padding: 12, minHeight: 48, fontSize: 17,
  } as const;
  const button = (label: string, onPress: () => void, disabled = busy, primary = false) => (
    <Pressable accessibilityRole="button" disabled={disabled} onPress={onPress}
      style={{ borderColor: theme.borderColor, borderWidth: 1, borderRadius: 10,
        padding: 12, minHeight: 48, opacity: disabled ? 0.55 : 1,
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
          {enabled === null && !busy ? button("إعادة المحاولة", refresh) : null}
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
              {standingLoading ? <Text style={{ color: theme.colorSecondary }}>جارٍ قراءة متاجرك من DSH…</Text> : null}
              {standingError ? <>
                <Text accessibilityRole="alert" style={{ color: theme.warningText }}>{standingError}</Text>
                {button("إعادة التحقق من المتاجر", refresh)}
              </> : null}
              {button("تسجيل الخروج", () => signOut(session.actorId))}
            </>
          ) : null}
          {enabled && !session && entryUncertain ? (
            <>
              <Text accessibilityRole="alert" style={{ color: theme.warningText }}>
                تعذّر تأكيد حالة الجلسة الحالية. لن يبدأ دخول جديد قبل إعادة التحقق أو إغلاق الجلسة.
              </Text>
              {button("إعادة التحقق من الجلسة", refresh)}
              {button("استرداد وإغلاق الجلسة غير المؤكدة", () => signOut(null))}
            </>
          ) : null}
          {enabled && !session && !entryUncertain && !ticket ? (
            <>
              <Text style={{ color: theme.colorSecondary }}>
                {mode === "join"
                  ? "للانضمام، تحقق أولًا من رقم الاختبار اليمني، ثم أكمل تسجيل متجرك غير المنشور لدى DSH. يصل الرمز إلى Mailpit."
                  : "أدخل رقم الاختبار اليمني المسموح به. رمز التحقق يصل إلى Mailpit."}
              </Text>
              <TextInput accessibilityLabel="رقم هاتف الاختبار" value={phone} onChangeText={setPhone}
                placeholder="مثال: 770000001" keyboardType="phone-pad" autoComplete="tel" editable={!busy}
                maxLength={13} style={fieldStyle} />
              {button("إرسال رمز التحقق", requestCode, busy, true)}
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
          {enabled && !session && !entryUncertain && ticket ? (
            <>
              <Text style={{ color: theme.color }}>أدخل الرمز المكوّن من ستة أرقام.</Text>
              <TextInput accessibilityLabel="رمز التحقق" value={code} onChangeText={setCode}
                keyboardType="number-pad" autoComplete="one-time-code" editable={!busy} maxLength={6} style={fieldStyle} />
              {button("دخول مساحة التاجر", signIn, busy || !/^\d{6}$/.test(code), true)}
              {button("طلب رمز جديد", requestCode)}
              {button("تغيير الرقم", () => { setTicket(""); setCode(""); setMessage(""); })}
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
          <MerchantWorkspace actorId={standing.session.actorId} stores={standing.value.stores}
            onRefresh={refresh} onSignOut={() => signOut(standing.session.actorId)} />
        </View>
      ) : null}
      {entry}
    </>
  );
}
