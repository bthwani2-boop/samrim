import { bindRouteForeground } from "@bthwani/device-readiness/route-foreground";
import type { OrderPreparation } from "@bthwani/dsh";
import { useMobileAppearance } from "@bthwani/expo-experience/appearance";
import { Link, useFocusEffect } from "expo-router";
import { useCallback, useRef, useState } from "react";
import { AppState, Platform, Pressable, ScrollView, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { readOrder, verifyOrderSession } from "./order-transport";
import { createOrderView, hiddenOrderView, type OrderTarget, type OrderView } from "./order-view";

const stages: Record<OrderPreparation["stage"], string> = {
  CREATED: "تم تأكيد الطلب",
  MERCHANT_ACCEPTED: "قبله التاجر",
  PREPARING: "جارٍ التجهيز",
  READY_FOR_DISPATCH: "جاهز للإرسال",
  READY_FOR_STORE_CAPTAIN: "جاهز لكابتن المتجر",
  READY_FOR_PICKUP: "جاهز للاستلام",
};

const orderStatus: Record<Exclude<OrderView["kind"], "ready" | "hidden">, string> = {
  loading: "جارٍ التحقق من الطلبات…",
  "session-required": "يلزم التحقق من الحساب قبل عرض الطلبات.",
  denied: "لا تتوفر صلاحية عرض الطلبات لهذه الجلسة.",
  unavailable: "تعذّر التحقق من الطلبات لدى الخدمة المختصة.",
};

/** Invalid selectors must not mount a private owner/session lifecycle. */
export function InvalidOrderDetail() {
  const { theme } = useMobileAppearance();
  return <SafeAreaView style={{ flex: 1, backgroundColor: theme.background }}>
    <ScrollView contentContainerStyle={{ padding: 24, gap: 16, width: "100%", maxWidth: 720, alignSelf: "center" }}>
      <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 26, fontWeight: "700" }}>تفاصيل الطلب</Text>
      <Text testID="invalid-order-route" accessibilityRole="alert" style={{ color: theme.dangerText }}>
        رابط الطلب غير صالح. افتح الطلب من سجل طلباتك.
      </Text>
      <Link href="/orders" replace style={{ color: theme.interactiveText, minHeight: 44 }}>العودة إلى طلباتي</Link>
    </ScrollView>
  </SafeAreaView>;
}

export default function OrderScreen({ target }: Readonly<{ target: OrderTarget }>) {
  const { theme } = useMobileAppearance();
  const [state, setState] = useState<OrderView>(hiddenOrderView);
  const lifecycle = useRef<ReturnType<typeof createOrderView> | null>(null);
  useFocusEffect(useCallback(() => bindRouteForeground(Platform.OS, AppState, active => {
    const controller = createOrderView({ target, active, read: readOrder, verify: verifyOrderSession },
      next => { if (lifecycle.current === controller) setState(next); });
    lifecycle.current = controller;
    return { sync: controller.sync, hide: controller.hide, stop() {
      if (lifecycle.current === controller) { lifecycle.current = null; setState(hiddenOrderView); }
      controller.stop();
    } };
  }), [target]));
  const displayed = lifecycle.current?.visible(state) ?? hiddenOrderView;
  const content = displayed.kind === "ready" ? displayed.content : null;
  const title = target.kind === "list" ? "طلباتي" : "تفاصيل الطلب";
  const card = { padding: 16, gap: 8, borderWidth: 1, borderColor: theme.borderColor, borderRadius: 12, backgroundColor: theme.surface };
  const action = { minHeight: 44, justifyContent: "center" as const };
  return <SafeAreaView style={{ flex: 1, backgroundColor: theme.background }}>
    <ScrollView contentContainerStyle={{ padding: 24, gap: 16, width: "100%", maxWidth: 720, alignSelf: "center" }}>
      <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 26, fontWeight: "700" }}>{title}</Text>
      {content?.kind === "list" ? <>
        {content.page.orders.length === 0 ? <Text testID="customer-orders-empty" style={{ color: theme.colorSecondary }}>لا توجد طلبات مؤكدة لحسابك.</Text> : null}
        {content.page.orders.map(row => <Link key={row.orderId} href={{ pathname: "/orders/[id]", params: { id: row.orderId, storeId: row.storeId } }} asChild
          onPress={event => {
            if (!lifecycle.current?.canOpen(displayed, row.orderId, row.storeId)) event.preventDefault();
          }}>
          <Pressable accessibilityRole="link" style={card}>
            <Text style={{ color: theme.color }}>طلب مؤكد</Text>
            <Text style={{ color: theme.colorSecondary }}>معرّف الطلب</Text>
            <Text style={{ color: theme.color }}>{row.orderId}</Text>
            <Text style={{ color: theme.colorSecondary }}>وقت التأكيد (UTC): {row.confirmedAt}</Text>
          </Pressable>
        </Link>)}
        {content.page.nextCursor ? <Pressable accessibilityRole="button" disabled={displayed.kind === "ready" && displayed.busy}
          onPress={() => lifecycle.current?.more(displayed)} style={action}>
          <Text style={{ color: theme.interactiveText }}>عرض المزيد من الطلبات</Text>
        </Pressable> : null}
      </> : content?.kind === "detail" ? <View style={card} testID="customer-order-preparation">
        <Text style={{ color: theme.color }}>{content.preparation.orderId}</Text>
        <Text style={{ color: theme.colorSecondary }}>مرحلة التجهيز المؤكدة</Text>
        <Text style={{ color: theme.color, fontSize: 20, fontWeight: "700" }}>{stages[content.preparation.stage]}</Text>
        <Text style={{ color: theme.colorSecondary }}>هذه القراءة لا تثبت تحصيل الدفع أو تسليم الطلب.</Text>
      </View> : displayed.kind !== "ready" && displayed.kind !== "hidden" ?
        <Text accessibilityLiveRegion="polite" style={{ color: theme.colorSecondary }}>
          {orderStatus[displayed.kind]}
        </Text> : null}
      {displayed.kind !== "loading" && displayed.kind !== "hidden" ?
        <Pressable accessibilityRole="button" style={action} onPress={() => lifecycle.current?.refresh()}>
          <Text style={{ color: theme.interactiveText }}>تحديث</Text>
        </Pressable> : null}
      {target.kind === "detail" ? <Link href="/orders" style={{ color: theme.interactiveText }}>العودة إلى طلباتي</Link> : null}
      {displayed.kind === "session-required" || displayed.kind === "denied" ?
        <Link href="/account" style={{ color: theme.interactiveText }}>التحقق من الحساب</Link> : null}
    </ScrollView>
  </SafeAreaView>;
}
