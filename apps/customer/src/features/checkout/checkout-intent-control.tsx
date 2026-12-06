import type { CustomerCheckoutIntentReceipt, CustomerCheckoutReviewInput } from "@bthwani/dsh";
import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import * as Crypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { useEffect, useRef, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import type { CartDisplayScope } from "../cart/cart-session";
import { withNativeCustomerJournal } from "../mutation-recovery/recovery-core";
import { type CheckoutRecoveryState, createCheckoutIntentRecovery } from "./checkout-intent-recovery";
import { listCheckoutIntents, readCheckoutIntent, recordCheckoutIntent } from "./checkout-intent-transport";
import type { CheckoutIntentDirectoryState } from "./checkout-intent-transport-core";
import CheckoutPaymentReadback from "./checkout-payment-readback";
import { checkoutConflictRecovery } from "./checkout-review-read";

const recoveryPort = {
  read: async (key: string) => Platform.OS === "web" ? window.localStorage.getItem(key) : SecureStore.getItemAsync(key, { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY }),
  write: async (key: string, value: string) => { await (Platform.OS === "web" ? window.localStorage.setItem(key, value) : SecureStore.setItemAsync(key, value, { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY })); },
  remove: async (key: string) => { await (Platform.OS === "web" ? window.localStorage.removeItem(key) : SecureStore.deleteItemAsync(key, { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY })); },
  lock: async <T,>(key: string, signal: AbortSignal, action: () => Promise<T>): Promise<T> => {
    if (Platform.OS !== "web") return withNativeCustomerJournal(Platform.OS, key, signal, action);
    if (!navigator.locks) throw Error("MUTATION_RECOVERY_LOCK_UNAVAILABLE");
    return navigator.locks.request(key, { signal }, () => { signal.throwIfAborted(); return action(); });
  },
  digest: (value: string) => Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, value),
  randomUUID: Crypto.randomUUID,
};

const recover = createCheckoutIntentRecovery(recoveryPort, { readCheckoutIntent, recordCheckoutIntent });

const messages: Record<Exclude<CheckoutRecoveryState["kind"], "selection-conflict">, string> = {
  "recorded": "سُجلت المحاولة الأصلية لدى DSH. ليست طلباً مؤكداً أو دفعاً.",
  "not-found": "لم يظهر سجل المحاولة بعد. أعد مراجعة البيانات الأصلية وحاول بالهوية نفسها.",
  "conflict": "تعارضت هوية المحاولة مع البيانات الأصلية. لم تُنشأ محاولة بديلة.",
  "unknown": "لم تتأكد نتيجة المحاولة. استعدها قبل أي إجراء آخر.",
  "unavailable": "تعذّر التحقق من المحاولة. لم تُستبدل هويتها.",
  "signed-out": "انتهت جلسة العميل. أعد فتح المراجعة.",
  "no-attempt": "لا توجد هوية محاولة محفوظة على هذا الجهاز لهذا المتجر.",
  "mismatch": "توجد محاولة سابقة ببيانات مختلفة. استعد المحاولة أو أعد إدخال بياناتها الأصلية.",
};

function intentMessage(state: CheckoutRecoveryState): string {
  if (state.kind !== "selection-conflict") return messages[state.kind];
  const reason = state.code === "ADDRESS_UNSERVICEABLE"
    ? "العنوان خارج نطاق التوصيل لهذا المتجر."
    : checkoutConflictRecovery[state.code].message;
  return `${reason} يبقى معرّف المحاولة الأصلية محفوظًا للاسترداد.`;
}

export default function CheckoutIntentControl({ actorId, storeId, input, scope, familyId }: Readonly<{
  actorId: string; storeId: string; input: CustomerCheckoutReviewInput | null; scope: CartDisplayScope; familyId: string | undefined;
}>) {
  const { theme } = useMobileAppearance();
  const [busyScope, setBusyScope] = useState<CartDisplayScope | null>(null);
  const [display, setDisplay] = useState<{ scope: CartDisplayScope; familyId: string | undefined; result: CheckoutRecoveryState | CheckoutIntentDirectoryState } | null>(null);
  const active = useRef<{ scope: CartDisplayScope; familyId: string | undefined; controller: AbortController } | null>(null);
  useEffect(() => {
    // One foreground generation owns the in-flight request and its display.
    return () => { if (active.current?.scope === scope && active.current.familyId === familyId) { active.current.controller.abort(); active.current = null; } };
  }, [scope, familyId]);
  const busy = busyScope === scope;
  const state = display?.scope === scope && display.familyId === familyId ? display.result : null;
  async function run(action: { kind: "record" | "recover" } | { kind: "directory"; after?: string | undefined } | { kind: "receipt"; receipt: CustomerCheckoutIntentReceipt }) {
    if (!scope.isCurrent() || active.current || (action.kind === "record" && !input)) return;
    const controller = new AbortController();
    active.current = { scope, familyId, controller };
    setBusyScope(scope);
    setDisplay(null);
    try {
      let result: CheckoutRecoveryState | CheckoutIntentDirectoryState;
      if (action.kind === "directory") {
        result = await listCheckoutIntents(actorId, storeId, action.after, controller.signal, familyId);
      } else if (action.kind === "receipt") {
        result = await readCheckoutIntent(actorId, storeId, action.receipt.operationId, controller.signal, familyId);
        if (result.kind === "recorded" && result.receipt.checkoutId !== action.receipt.checkoutId) result = { kind: "unavailable" };
      } else {
        result = await recover(actorId, storeId, action.kind === "record" && input ? input : undefined, controller.signal, familyId);
      }
      if (active.current?.controller !== controller || controller.signal.aborted || !scope.isCurrent()) return;
      if ("expiresAt" in result && !scope.admitExpiry(result.expiresAt)) return;
      setDisplay({ scope, familyId, result });
    } finally {
      if (active.current?.controller === controller) { active.current = null; setBusyScope(null); }
    }
  }
  const canRecord = !busy && input !== null && state?.kind !== "recorded";
  const style = { minHeight: 44, padding: 12, borderWidth: 1, borderColor: theme.borderColor, borderRadius: 8 };
  return <View testID="checkout-intent-control" style={{ gap: 8 }}>
    <Text style={{ color: theme.colorSecondary }}>تسجيل المحاولة لا يحجز المخزون ولا يخصم الرصيد ولا يؤكد الطلب.</Text>
    <Pressable testID="checkout-record-intent" accessibilityRole="button" disabled={!canRecord}
      accessibilityState={{ disabled: !canRecord }} style={{ ...style, opacity: canRecord ? 1 : 0.5 }} onPress={() => void run({ kind: "record" })}>
      <Text style={{ color: theme.interactiveText }}>تسجيل محاولة الشراء دون دفع</Text>
    </Pressable>
    <Pressable testID="checkout-recover-intent" accessibilityRole="button" disabled={busy}
      accessibilityState={{ disabled: busy }} style={style} onPress={() => void run({ kind: "recover" })}>
      <Text style={{ color: theme.interactiveText }}>استرداد محاولة الشراء السابقة</Text>
    </Pressable>
    <Pressable testID="checkout-intent-history" accessibilityRole="button" disabled={busy}
      accessibilityState={{ disabled: busy }} style={style} onPress={() => void run({ kind: "directory" })}>
      <Text style={{ color: theme.interactiveText }}>عرض المحاولات المسجلة لدى DSH</Text>
    </Pressable>
    {state?.kind === "directory" && scope.isCurrent() ? <View style={{ gap: 8 }}>
      <Text style={{ color: theme.colorSecondary }}>سجل للقراءة فقط، وليس اختياراً لمحاولة نشطة أو تأكيداً لطلب أو دفع.</Text>
      {state.page.intents.length === 0 ? <Text style={{ color: theme.colorSecondary }}>لا توجد محاولات في هذه الصفحة. لا يثبت ذلك نتيجة محاولة قيد التنفيذ.</Text> : null}
      {state.page.intents.map(receipt => <Pressable key={receipt.checkoutId} accessibilityRole="button" disabled={busy}
        accessibilityState={{ disabled: busy }} style={style} onPress={() => void run({ kind: "receipt", receipt })}>
        <Text style={{ color: theme.interactiveText }}>{receipt.checkoutId}</Text>
        <Text style={{ color: theme.colorSecondary }}>نسخة السلة: {receipt.cartVersion} — قراءة الإيصال الأصلي</Text>
      </Pressable>)}
      {state.page.nextCursor ? <Pressable accessibilityRole="button" disabled={busy}
        accessibilityState={{ disabled: busy }} style={style} onPress={() => void run({ kind: "directory", after: state.page.nextCursor })}>
        <Text style={{ color: theme.interactiveText }}>الصفحة التالية</Text>
      </Pressable> : null}
    </View> : null}
    {busy ? <Text accessibilityLiveRegion="polite" style={{ color: theme.colorSecondary }}>جارٍ التحقق لدى DSH...</Text> : null}
    {state?.kind === "recorded" && scope.isCurrent() ? <>
      <Text style={{ color: theme.colorSecondary }}>{state.receipt.checkoutId} — نسخة السلة: {state.receipt.cartVersion}</Text>
      <CheckoutPaymentReadback key={state.receipt.checkoutId} receipt={state.receipt} scope={scope} familyId={familyId}
        onSignedOut={() => setDisplay({ scope, familyId, result: { kind: "signed-out" } })} />
    </> : null}
    {state && state.kind !== "directory" && scope.isCurrent() ? <Text testID="checkout-intent-state" accessibilityLiveRegion="polite"
      style={{ color: theme.colorSecondary }}>{intentMessage(state)}</Text> : null}
  </View>;
}
