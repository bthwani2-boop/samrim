import type { CaptainStanding } from "@bthwani/dsh";
import { useMobileAppearance } from "@bthwani/expo-experience/appearance";
import { WltReadError } from "@bthwani/wlt";
import { useCallback, useEffect, useRef, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import type { CaptainSessionView } from "../access/captain-session";
import { type CaptainSettlementSnapshot, createCaptainSettlementTransport } from "./captain-settlement-transport";

type LoadState =
  | Readonly<{ kind: "loading" }>
  | Readonly<{ kind: "ready"; data: CaptainSettlementSnapshot }>
  | Readonly<{ kind: "unavailable" }>;

type SubmitState =
  | Readonly<{ kind: "idle" }>
  | Readonly<{ kind: "submitting" }>
  | Readonly<{ kind: "recorded"; intakeId: string; state: "RECORDED" | "REPLAYED" }>
  | Readonly<{ kind: "error"; message: string }>;

function generateOperationId(): string {
  const bytes = new Uint8Array(12);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `cap-intake-${hex}`;
}

export function CaptainSettlementSection({
  standing,
  session,
  familyId,
}: Readonly<{
  standing: CaptainStanding;
  session: CaptainSessionView;
  familyId: string | undefined;
}>) {
  const { theme } = useMobileAppearance();
  const [transport] = useState(() => createCaptainSettlementTransport(session, familyId));
  const [loadState, setLoadState] = useState<LoadState>({ kind: "loading" });
  const [amountInput, setAmountInput] = useState("");
  const [submitState, setSubmitState] = useState<SubmitState>({ kind: "idle" });
  const abortRef = useRef<AbortController | null>(null);

  const load = useCallback(() => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoadState({ kind: "loading" });
    transport
      .read(standing, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setLoadState({ kind: "ready", data });
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoadState({ kind: "unavailable" });
      });
  }, [standing, transport]);

  useEffect(() => {
    load();
    return () => {
      abortRef.current?.abort();
    };
  }, [load]);

  const handleSubmit = useCallback(async () => {
    const trimmed = amountInput.trim();
    if (!/^[1-9][0-9]{0,18}$/.test(trimmed)) {
      setSubmitState({ kind: "error", message: "أدخل مبلغًا صحيحًا بالريال اليمني (أكبر من صفر)." });
      return;
    }
    setSubmitState({ kind: "submitting" });
    const controller = new AbortController();
    try {
      const receipt = await transport.submitIntake(
        standing,
        { operationId: generateOperationId(), requestedAmountYer: trimmed },
        controller.signal,
      );
      setSubmitState({ kind: "recorded", intakeId: receipt.intakeId, state: receipt.state });
      setAmountInput("");
      load();
    } catch (err) {
      if (err instanceof WltReadError && err.status === 409) {
        setSubmitState({ kind: "error", message: "تعارض في رقم العملية؛ يرجى المحاولة مجددًا." });
      } else {
        setSubmitState({ kind: "error", message: "تعذّر تسجيل طلب التسوية لدى WLT. يرجى المحاولة لاحقًا." });
      }
    }
  }, [amountInput, load, standing, transport]);

  const destination = loadState.kind === "ready" ? loadState.data.destination.destination : null;
  const latestIntake = loadState.kind === "ready" ? loadState.data.intake.intake : null;

  return (
    <View
      style={{
        padding: 18,
        gap: 12,
        borderWidth: 1,
        borderColor: theme.borderColor,
        borderRadius: 14,
        backgroundColor: theme.surface,
      }}
    >
      <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 20, fontWeight: "700" }}>
        وجهة الاستلام وطلب التسوية
      </Text>

      {loadState.kind === "loading" ? (
        <Text testID="captain-settlement-loading" style={{ color: theme.colorSecondary }}>
          جارٍ التحقق من وجهة الاستلام وطلبات التسوية لدى WLT…
        </Text>
      ) : loadState.kind === "unavailable" ? (
        <View style={{ gap: 8 }}>
          <Text testID="captain-settlement-unavailable" accessibilityRole="alert" style={{ color: theme.warningText }}>
            تعذّر تحميل بيانات التسوية من WLT.
          </Text>
          <Pressable
            accessibilityRole="button"
            testID="captain-settlement-retry"
            onPress={load}
            style={{
              minHeight: 44,
              justifyContent: "center",
              borderWidth: 1,
              borderColor: theme.borderColor,
              borderRadius: 10,
              paddingHorizontal: 12,
            }}
          >
            <Text style={{ color: theme.interactiveText, fontWeight: "600" }}>إعادة المحاولة</Text>
          </Pressable>
        </View>
      ) : (
        <View style={{ gap: 12 }}>
          <View style={{ gap: 4, paddingBottom: 8, borderBottomWidth: 1, borderColor: theme.borderColor }}>
            <Text style={{ color: theme.colorSecondary }}>وجهة الاستلام المعتمدة لدى المالية</Text>
            {destination && destination.status === "VERIFIED" ? (
              <View testID="captain-settlement-destination-verified" style={{ gap: 2 }}>
                <Text style={{ color: theme.color, fontWeight: "700" }}>{destination.officialName}</Text>
                <Text style={{ color: theme.colorSecondary }}>
                  {destination.providerId} · {destination.identifierType}: {destination.receivingIdentifier}
                </Text>
              </View>
            ) : (
              <Text testID="captain-settlement-destination-missing" style={{ color: theme.warningText }}>
                لا توجد وجهة استلام معتمدة حاليًا. عند إرسال طلب تسوية سيُحال للمراجعة المالية أولًا.
              </Text>
            )}
          </View>

          {latestIntake ? (
            <View
              testID="captain-settlement-latest-intake"
              style={{ gap: 4, paddingBottom: 8, borderBottomWidth: 1, borderColor: theme.borderColor }}
            >
              <Text style={{ color: theme.colorSecondary }}>آخر طلب تسوية مسجّل</Text>
              <Text style={{ color: theme.color, fontWeight: "700" }}>
                {latestIntake.requestedAmountYer} ريال يمني —{" "}
                {latestIntake.intakeState === "READY_FOR_PAYOUT" ? "جاهز للصرف" : "قيد المراجعة المالية"}
              </Text>
              <Text selectable style={{ color: theme.colorSecondary, writingDirection: "auto" }}>
                {latestIntake.intakeId}
              </Text>
            </View>
          ) : (
            <Text testID="captain-settlement-no-intake" style={{ color: theme.colorSecondary }}>
              لا توجد طلبات تسوية مسجّلة حاليًا.
            </Text>
          )}

          <View style={{ gap: 8 }}>
            <Text style={{ color: theme.color, fontWeight: "600" }}>تقديم طلب تسوية جديد (ريال يمني)</Text>
            <TextInput
              testID="captain-settlement-amount-input"
              value={amountInput}
              onChangeText={setAmountInput}
              keyboardType="numeric"
              placeholder="مثال: 5000"
              placeholderTextColor={theme.colorSecondary}
              editable={submitState.kind !== "submitting"}
              style={{
                minHeight: 48,
                borderWidth: 1,
                borderColor: theme.borderColor,
                borderRadius: 10,
                paddingHorizontal: 12,
                color: theme.color,
                backgroundColor: theme.background,
              }}
            />
            <Pressable
              accessibilityRole="button"
              testID="captain-settlement-submit"
              disabled={submitState.kind === "submitting"}
              accessibilityState={{ disabled: submitState.kind === "submitting", busy: submitState.kind === "submitting" }}
              onPress={() => {
                void handleSubmit();
              }}
              style={{
                minHeight: 48,
                justifyContent: "center",
                alignItems: "center",
                borderWidth: 1,
                borderColor: theme.borderColor,
                borderRadius: 10,
                paddingHorizontal: 12,
              }}
            >
              <Text style={{ color: theme.interactiveText, fontWeight: "700" }}>
                {submitState.kind === "submitting" ? "جارٍ إرسال الطلب…" : "إرسال طلب التسوية"}
              </Text>
            </Pressable>
            {submitState.kind === "recorded" ? (
              <Text testID="captain-settlement-recorded" style={{ color: theme.color }}>
                تم تسجيل طلب التسوية ({submitState.intakeId}).
              </Text>
            ) : null}
            {submitState.kind === "error" ? (
              <Text testID="captain-settlement-error" accessibilityRole="alert" style={{ color: theme.warningText }}>
                {submitState.message}
              </Text>
            ) : null}
          </View>
        </View>
      )}
    </View>
  );
}
