import type { CustomerCheckoutReviewInput } from "@bthwani/dsh";
import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import { CryptoDigestAlgorithm, digestStringAsync, randomUUID } from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { useEffect, useRef, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import type { CartDisplayScope } from "../cart/cart-session";
import { type CheckoutRecoveryPort, type CheckoutRecoveryState, createCheckoutIntentRecovery } from "./checkout-intent-recovery";
import { readCheckoutIntent, recordCheckoutIntent } from "./checkout-intent-transport";

const secure = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
const queues = new Map<string, Promise<void>>();
const port: CheckoutRecoveryPort = {
  read: async key => Platform.OS === "web" ? window.localStorage.getItem(key) : SecureStore.getItemAsync(key, secure),
  write: async (key, value) => {
    if (Platform.OS === "web") window.localStorage.setItem(key, value);
    else await SecureStore.setItemAsync(key, value, secure);
  },
  lock: (key, signal, action) => {
    if (Platform.OS === "web") {
      if (!window.navigator.locks) return Promise.reject(Error("CHECKOUT_RECOVERY_LOCK_UNAVAILABLE"));
      return window.navigator.locks.request(key, { signal }, action);
    }
    const result = (queues.get(key) ?? Promise.resolve()).then(() => {
      signal.throwIfAborted();
      return action();
    });
    const tail = result.then(() => undefined, () => undefined);
    queues.set(key, tail);
    void tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
    return result;
  },
  digest: value => digestStringAsync(CryptoDigestAlgorithm.SHA256, value),
  randomUUID,
};
const recover = createCheckoutIntentRecovery(port, { readCheckoutIntent, recordCheckoutIntent });

const messages: Record<CheckoutRecoveryState["kind"], string> = {
  "recorded": "سُجلت المحاولة الأصلية لدى DSH. ليست طلباً مؤكداً أو دفعاً.",
  "not-found": "لم يظهر سجل المحاولة بعد. أعد مراجعة البيانات الأصلية وحاول بالهوية نفسها.",
  "conflict": "تعارضت هوية المحاولة مع البيانات الأصلية. لم تُنشأ محاولة بديلة.",
  "unknown": "لم تتأكد نتيجة المحاولة. استعدها قبل أي إجراء آخر.",
  "unavailable": "تعذّر التحقق من المحاولة. لم تُستبدل هويتها.",
  "signed-out": "انتهت جلسة العميل. أعد فتح المراجعة.",
  "no-attempt": "لا توجد هوية محاولة محفوظة على هذا الجهاز لهذا المتجر.",
  "mismatch": "توجد محاولة سابقة ببيانات مختلفة. استعد المحاولة أو أعد إدخال بياناتها الأصلية.",
};

export default function CheckoutIntentControl({ actorId, storeId, input, scope }: Readonly<{
  actorId: string; storeId: string; input: CustomerCheckoutReviewInput | null; scope: CartDisplayScope;
}>) {
  const { theme } = useMobileAppearance();
  const [busyScope, setBusyScope] = useState<CartDisplayScope | null>(null);
  const [display, setDisplay] = useState<{ scope: CartDisplayScope; result: CheckoutRecoveryState } | null>(null);
  const active = useRef<{ scope: CartDisplayScope; controller: AbortController } | null>(null);
  useEffect(() => {
    // One foreground generation owns the in-flight request and its display.
    return () => { if (active.current?.scope === scope) { active.current.controller.abort(); active.current = null; } };
  }, [scope]);
  const busy = busyScope === scope;
  const state = display?.scope === scope ? display.result : null;
  async function run(write: boolean) {
    if (!scope.isCurrent() || active.current || (write && !input)) return;
    const controller = new AbortController();
    active.current = { scope, controller };
    setBusyScope(scope);
    setDisplay(null);
    try {
      const result = await recover(actorId, storeId, write && input ? input : undefined, controller.signal);
      if (active.current?.controller !== controller || controller.signal.aborted || !scope.isCurrent()) return;
      if ("expiresAt" in result && !scope.admitExpiry(result.expiresAt)) return;
      setDisplay({ scope, result });
    } finally {
      if (active.current?.controller === controller) { active.current = null; setBusyScope(null); }
    }
  }
  const canRecord = !busy && input !== null && state?.kind !== "recorded";
  const style = { minHeight: 44, padding: 12, borderWidth: 1, borderColor: theme.borderColor, borderRadius: 8 };
  return <View testID="checkout-intent-control" style={{ gap: 8 }}>
    <Text style={{ color: theme.colorSecondary }}>تسجيل المحاولة لا يحجز المخزون ولا يخصم الرصيد ولا يؤكد الطلب.</Text>
    <Pressable testID="checkout-record-intent" accessibilityRole="button" disabled={!canRecord}
      accessibilityState={{ disabled: !canRecord }} style={{ ...style, opacity: canRecord ? 1 : 0.5 }} onPress={() => void run(true)}>
      <Text style={{ color: theme.interactiveText }}>تسجيل محاولة الشراء دون دفع</Text>
    </Pressable>
    <Pressable testID="checkout-recover-intent" accessibilityRole="button" disabled={busy}
      accessibilityState={{ disabled: busy }} style={style} onPress={() => void run(false)}>
      <Text style={{ color: theme.interactiveText }}>استرداد محاولة الشراء السابقة</Text>
    </Pressable>
    {busy ? <Text accessibilityLiveRegion="polite" style={{ color: theme.colorSecondary }}>جارٍ التحقق لدى DSH...</Text> : null}
    {state && scope.isCurrent() ? <Text testID="checkout-intent-state" accessibilityLiveRegion="polite"
      style={{ color: theme.colorSecondary }}>{messages[state.kind]}</Text> : null}
  </View>;
}
