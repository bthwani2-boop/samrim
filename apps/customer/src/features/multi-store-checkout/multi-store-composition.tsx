import { type CustomerCartDirectory, type CustomerCheckoutIntentPage, type CustomerCheckoutIntentReceipt, checkoutCompositionMaxChildren } from "@bthwani/dsh";
import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import { Link } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { CartDisplayScope } from "../cart/cart-session";
import { listCheckoutIntents } from "../checkout/checkout-intent-transport";
import CheckoutPaymentReadback from "../checkout/checkout-payment-readback";
import { mutationRecoveryStorage } from "../mutation-recovery/recovery-storage";
import { exchangeCheckoutComposition } from "./checkout-composition-exchange";
import { type CompositionRecovery, createCheckoutCompositionRecovery } from "./checkout-composition-recovery";

const recover = createCheckoutCompositionRecovery(mutationRecoveryStorage, exchangeCheckoutComposition);
const messages: Record<CompositionRecovery["kind"], string> = {
  "recorded": "سُجّلت المحاولة المجمّعة لدى DSH.",
  "not-found": "لم يظهر السجل بعد. أعد اختيار المحاولات الأصلية لمتابعتها بالمعرّف نفسه.",
  "conflict": "رفض DSH الجمع. قد تكون إحدى المحاولات مرتبطة بمجموعة أخرى.",
  "unknown": "لم تتأكد نتيجة الجمع. استرد المحاولة الأصلية قبل بدء مجموعة أخرى.",
  "unavailable": "تعذّر التحقق من المحاولة المجمّعة لدى DSH.",
  "signed-out": "انتهت جلسة العميل.",
  "no-attempt": "لا توجد محاولة مجمّعة محفوظة على هذا الجهاز لهذا الحساب.",
  "selection-changed": "توجد محاولة سابقة لم تُحسم بعد. استردها أو اختر المحاولات الأصلية نفسها.",
};
type Action = { kind: "directory"; store: string; after?: string | undefined } | { kind: "record" | "recover" };

export default function MultiStoreComposition({ page, familyId, current, admitExpiry, onSignedOut, selected, onSelect, readOnly = false }: Readonly<{
  page: CustomerCartDirectory; current: () => boolean; admitExpiry: (expiresAt: number) => boolean; onSignedOut: () => void;
  familyId: string | undefined;
  selected: ReadonlyMap<string, CustomerCheckoutIntentReceipt>;
  onSelect: (selection: ReadonlyMap<string, CustomerCheckoutIntentReceipt>) => void;
  readOnly?: boolean;
}>) {
  const { theme } = useMobileAppearance();
  const active = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [directory, setDirectory] = useState<CustomerCheckoutIntentPage | null>(null);
  const [directoryError, setDirectoryError] = useState("");
  const [result, setResult] = useState<CompositionRecovery | null>(null);
  useEffect(() => () => { active.current?.abort(); active.current = null; }, []);

  function select(receipt: CustomerCheckoutIntentReceipt) {
    if (active.current || !current() || directory?.storeId !== receipt.storeId || receipt.actorId !== page.actorId ||
      (selected.size >= checkoutCompositionMaxChildren && !selected.has(receipt.storeId))) return;
    onSelect(new Map(selected).set(receipt.storeId, receipt));
    setDirectory(null);
    setResult(null);
  }

  function remove(storeId: string) {
    if (readOnly || active.current || !current()) return;
    const next = new Map(selected);
    next.delete(storeId);
    onSelect(next);
    setResult(null);
  }

  async function run(action: Action) {
    if ((readOnly && action.kind !== "directory") || active.current || !current()) return;
    const controller = new AbortController();
    active.current = controller;
    const signal = controller.signal;
    const canShow = () => active.current === controller && !signal.aborted && current();
    setBusy(true);
    setDirectory(null);
    setDirectoryError("");
    setResult(null);
    try {
      if (action.kind === "directory") {
        const state = await listCheckoutIntents(page.actorId, action.store, action.after, signal, familyId);
        if (!canShow()) return;
        if (state.kind === "signed-out") { onSignedOut(); return; }
        if (state.kind !== "directory") { setDirectoryError(action.store); return; }
        if (admitExpiry(state.expiresAt)) setDirectory(state.page);
        return;
      }
      const selection = action.kind === "record" ? Array.from(selected.values(), ({ storeId, operationId }) => ({ storeId, operationId })) : undefined;
      const state = await recover(page.actorId, selection, signal, familyId);
      if (!canShow()) return;
      if (state.kind === "signed-out") { onSignedOut(); return; }
      if ("expiresAt" in state && !admitExpiry(state.expiresAt)) return;
      setResult(state);
    } catch {
      if (canShow()) {
        if (action.kind === "directory") setDirectoryError(action.store);
        else setResult({ kind: "unavailable" });
      }
    } finally {
      if (active.current === controller) { active.current = null; setBusy(false); }
    }
  }

  if (!current()) return null;
  const paymentScope: CartDisplayScope = { isCurrent: current, admitExpiry };
  const button = { minHeight: 44, padding: 12, borderRadius: 10, backgroundColor: theme.actionSoft, justifyContent: "center" as const };
  const canRecord = selected.size >= 2 && !busy;
  return <View style={{ gap: 12 }}>
    {page.carts.map(cart => {
      const choice = selected.get(cart.storeId);
      const canChoose = !busy && (selected.size < checkoutCompositionMaxChildren || !!choice);
      return <View key={cart.storeId} style={{ backgroundColor: theme.surface, borderColor: theme.borderColor, borderWidth: 1, borderRadius: 12, padding: 14, gap: 8 }}>
        <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 18, fontWeight: "700" }}>{cart.storeName || "متجر غير متاح"}</Text>
        <Text style={{ color: theme.colorSecondary }}>عدد الأصناف {cart.lineCount}</Text>
        <Link href={{ pathname: "/cart/[storeId]", params: { storeId: cart.storeId } }} asChild onPress={event => { if (!current()) event.preventDefault(); }}>
          <Pressable accessibilityRole="link" style={button}><Text style={{ color: theme.interactiveText }}>مراجعة سلة المتجر</Text></Pressable>
        </Link>
        {cart.storeName ? <Pressable accessibilityRole="button" disabled={!canChoose} accessibilityState={{ disabled: !canChoose }}
          style={button} onPress={() => void run({ kind: "directory", store: cart.storeId })}>
          <Text style={{ color: theme.interactiveText }}>{readOnly ? "عرض محاولات الشراء المحفوظة" : choice ? "تغيير المحاولة المختارة" : "اختيار محاولة شراء محفوظة"}</Text>
        </Pressable> : null}
        {choice ? <Text style={{ color: theme.colorSecondary }}>المحاولة المختارة من نسخة السلة {choice.cartVersion}</Text> : null}
        {directoryError === cart.storeId ? <Text accessibilityRole="alert" style={{ color: theme.warningText }}>تعذّر تحميل محاولات هذا المتجر.</Text> : null}
        {directory?.storeId === cart.storeId ? <View style={{ gap: 8 }}>
          {directory.intents.length === 0 ? <Text style={{ color: theme.colorSecondary }}>لا توجد محاولات شراء محفوظة لهذا المتجر.</Text> : null}
          {directory.intents.map(receipt => readOnly ? <View key={receipt.checkoutId} style={button}>
            <Text style={{ color: theme.color }}>محاولة من نسخة السلة {receipt.cartVersion}</Text>
            <Text style={{ color: theme.colorSecondary }}>{receipt.checkoutId}</Text>
          </View> : <Pressable key={receipt.checkoutId} accessibilityRole="button" style={button} onPress={() => select(receipt)}>
            <Text style={{ color: theme.interactiveText }}>اختيار المحاولة من نسخة السلة {receipt.cartVersion}</Text>
            <Text style={{ color: theme.colorSecondary }}>{receipt.checkoutId}</Text>
          </Pressable>)}
          {directory.nextCursor ? <Pressable accessibilityRole="button" style={button}
            onPress={() => void run({ kind: "directory", store: cart.storeId, after: directory.nextCursor })}>
            <Text style={{ color: theme.interactiveText }}>المزيد من المحاولات</Text>
          </Pressable> : null}
        </View> : null}
      </View>;
    })}
    {!readOnly ? <>
    {selected.size > 0 ? <View style={{ gap: 6 }}>
      <Text accessibilityRole="header" style={{ color: theme.color }}>المحاولات المختارة ({selected.size} من {checkoutCompositionMaxChildren})</Text>
      {Array.from(selected.values(), receipt => <Pressable key={receipt.checkoutId} accessibilityRole="button" disabled={busy}
        accessibilityState={{ disabled: busy }} style={button} onPress={() => remove(receipt.storeId)}>
        <Text style={{ color: theme.interactiveText }}>إزالة محاولة {page.carts.find(cart => cart.storeId === receipt.storeId)?.storeName || receipt.storeId}</Text>
      </Pressable>)}
    </View> : null}
    {page.carts.length > 0 || selected.size > 0 ? <Pressable testID="record-multi-store-composition" accessibilityRole="button" disabled={!canRecord}
      accessibilityState={{ disabled: !canRecord }} style={{ ...button, opacity: canRecord ? 1 : 0.55 }} onPress={() => void run({ kind: "record" })}>
      <Text style={{ color: theme.interactiveText }}>جمع المحاولات المختارة</Text>
    </Pressable> : null}
    <Pressable testID="recover-multi-store-composition" accessibilityRole="button" disabled={busy} accessibilityState={{ disabled: busy }}
      style={button} onPress={() => void run({ kind: "recover" })}>
      <Text style={{ color: theme.interactiveText }}>استرداد آخر محاولة مجمّعة</Text>
    </Pressable>
    {busy ? <Text accessibilityLiveRegion="polite" style={{ color: theme.colorSecondary }}>جارٍ التحقق لدى DSH...</Text> : null}
    {result ? <Text testID="multi-store-composition-status" accessibilityLiveRegion="polite" style={{ color: theme.colorSecondary }}>{messages[result.kind]}</Text> : null}
    {result?.kind === "recorded" ? <View style={{ gap: 6 }}>
      <Text style={{ color: theme.color }}>{result.receipt.parentCheckoutId}</Text>
      {result.receipt.children.map(receipt => {
        const storeName = page.carts.find(cart => cart.storeId === receipt.storeId)?.storeName || receipt.storeId;
        return <View key={receipt.checkoutId} style={{ gap: 6 }}>
          <Text accessibilityRole="header" style={{ color: theme.color }}>{storeName}</Text>
          <Text style={{ color: theme.colorSecondary }}>{receipt.checkoutId}</Text>
          <CheckoutPaymentReadback receipt={receipt} scope={paymentScope} familyId={familyId} onSignedOut={onSignedOut} storeName={storeName} />
        </View>;
      })}
    </View> : null}
    </> : null}
  </View>;
}
