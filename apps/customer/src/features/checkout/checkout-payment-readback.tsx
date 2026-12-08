import type { CustomerCheckoutIntentReceipt } from "@bthwani/dsh";
import { useMobileAppearance } from "@bthwani/expo-experience/appearance";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { formatExactYer } from "../../components/format-exact-yer";
import type { PrivatePresentationScope } from "../access/private-presentation-scope";
import { readOrderPayment } from "../wallet/wallet-read";

const paymentNames = { COD: "نقدًا", WALLET: "المحفظة", MIXED: "المحفظة والنقد" } as const;

export default function CheckoutPaymentReadback({ receipt, scope, onSignedOut, storeName, familyId }: Readonly<{
  receipt: CustomerCheckoutIntentReceipt; scope: PrivatePresentationScope; familyId: string | undefined; onSignedOut: () => void; storeName?: string;
}>) {
  const { theme } = useMobileAppearance();
  const active = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [state, setState] = useState<Awaited<ReturnType<typeof readOrderPayment>> | null>(null);
  useEffect(() => () => { active.current?.abort(); active.current = null; }, []);

  async function readPayment() {
    if (active.current || !scope.isCurrent()) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setState(null);
    try {
      const result = await readOrderPayment(receipt.actorId, receipt.storeId, receipt.checkoutId, controller.signal, familyId);
      if (controller.signal.aborted || active.current !== controller || !scope.isCurrent()) return;
      if (result.kind === "signed-out") { onSignedOut(); return; }
      if (result.kind === "ready" && !scope.admitExpiry(result.expiresAt)) return;
      setState(result);
    } catch {
      if (!controller.signal.aborted && active.current === controller && scope.isCurrent()) setState({ kind: "unavailable" });
    } finally {
      if (active.current === controller) { active.current = null; setBusy(false); }
    }
  }

  if (!scope.isCurrent()) return null;
  const allocation = state?.kind === "ready" ? state.value.allocation : null;
  return <View style={{ gap: 8 }}>
    <Pressable testID="checkout-read-payment" accessibilityRole="button" disabled={busy}
      accessibilityLabel={storeName ? `قراءة حالة تخصيص الدفع لمتجر ${storeName}` : undefined}
      accessibilityState={{ disabled: busy, busy }} onPress={() => void readPayment()}
      style={{ minHeight: 44, padding: 12, borderWidth: 1, borderColor: theme.borderColor, borderRadius: 8 }}>
      <Text style={{ color: theme.interactiveText }}>{busy ? "جارٍ قراءة حالة الدفع..." : "قراءة حالة تخصيص الدفع"}</Text>
    </Pressable>
    {state ? <Text testID="checkout-payment-state" accessibilityLiveRegion="polite" style={{ color: theme.colorSecondary }}>
      {state.kind !== "ready" ? "تعذّر التحقق من حالة التخصيص لدى WLT."
        : allocation?.state === "RELEASED" ? "أُفرج عن تخصيص الدفع لهذه المحاولة."
        : allocation ? `التخصيص قائم بطريقة ${paymentNames[allocation.method]}. تأكيد الطلب والتحصيل لهما حالة مستقلة.`
        : "لا يوجد تخصيص دفع مسجّل لهذه المحاولة حاليًا."}
    </Text> : null}
    {allocation?.state === "ALLOCATED" ? <Text style={{ color: theme.colorSecondary }}>
      الإجمالي {formatExactYer(allocation.totalYer)} ريال يمني، المحفظة {formatExactYer(allocation.walletYer)}، النقد {formatExactYer(allocation.cashYer)}.
    </Text> : null}
  </View>;
}
