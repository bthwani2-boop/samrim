import { listCurrentMerchantStoreOrders, type MerchantDSHStanding, type OrderPreparation, readOrderPreparation } from "@bthwani/dsh";
import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import { useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Pressable, Text, View } from "react-native";
import { withNativeMerchantSession } from "../access/admission-transport";
import type { MerchantWorkspaceAccess } from "../access/entry-access";
import { createMerchantOrders, type OrderContent } from "./merchant-orders";

const stageLabels: Record<OrderPreparation["stage"], string> = {
  CREATED: "تم إنشاء الطلب",
  MERCHANT_ACCEPTED: "تم قبول الطلب",
  PREPARING: "قيد التجهيز",
  READY_FOR_DISPATCH: "جاهز للإرسال",
  READY_FOR_STORE_CAPTAIN: "جاهز لمندوب المتجر",
  READY_FOR_PICKUP: "جاهز للاستلام",
};

function StoreOrders({ access, actorId, storeId }: Readonly<{ access: MerchantWorkspaceAccess; actorId: string; storeId: string }>) {
  const { theme } = useMobileAppearance();
  const controller = useMemo(() => createMerchantOrders(actorId, storeId, (target, signal) =>
    withNativeMerchantSession<OrderContent>(signal, async (bearer, origin) => target.kind === "list"
      ? { kind: "list", page: await listCurrentMerchantStoreOrders(origin, bearer, actorId, storeId, target.after, signal) }
      : { kind: "detail", preparation: await readOrderPreparation(origin, bearer, storeId, target.orderId, signal) }, actorId)), [actorId, storeId]);
  const view = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getServerSnapshot);
  useLayoutEffect(() => controller.bindWorkspace(access), [controller, access]);
  const button = { minHeight: 44, justifyContent: "center" as const, paddingHorizontal: 12, borderWidth: 1, borderRadius: 10, borderColor: theme.borderColor };
  return <View testID="merchant-orders-directory" style={{ gap: 12 }}>
    {view.kind === "ready" || view.kind === "unavailable" ? <Pressable accessibilityRole="button" onPress={controller.refresh} style={button}>
      <Text style={{ color: theme.interactiveText }}>{view.kind === "unavailable" ? "إعادة المحاولة" :
        view.target.kind === "detail" ? "تحديث تفاصيل الطلب" : "تحديث الطلبات"}</Text>
    </Pressable> : null}
    {view.kind === "ready" ? view.content.kind === "list" ? <>
      {view.content.page.orders.length === 0 ? <Text style={{ color: theme.colorSecondary }}>لا توجد طلبات في هذه الصفحة.</Text> : null}
      {view.content.page.orders.map(order => <Pressable key={order.orderId} accessibilityRole="button" style={button}
        onPress={() => controller.open(view, order.orderId)}>
        <Text style={{ color: theme.color }}>{order.orderId}</Text>
        <Text style={{ color: theme.colorSecondary }}>{order.confirmedAt} UTC</Text>
      </Pressable>)}
      {view.content.page.nextCursor ? <Pressable accessibilityRole="button" style={button} onPress={() => controller.next(view)}>
        <Text style={{ color: theme.interactiveText }}>الصفحة التالية</Text>
      </Pressable> : null}
    </> : <View testID="merchant-order-preparation" style={{ gap: 8 }}>
      <Text style={{ color: theme.color }}>{view.content.preparation.orderId}</Text>
      <Text style={{ color: theme.color }}>{stageLabels[view.content.preparation.stage]}</Text>
      <Pressable accessibilityRole="button" style={button} onPress={() => controller.back(view)}>
        <Text style={{ color: theme.interactiveText }}>العودة إلى الطلبات</Text>
      </Pressable>
    </View> : <>
      <Text accessibilityLiveRegion="polite" style={{ color: theme.colorSecondary }}>
        {view.kind === "loading" ? "جارٍ قراءة الطلبات" : view.kind === "unavailable" ? "تعذرت القراءة من خدمة الطلبات." : "تتطلب قراءة الطلبات جلسة متجر مؤكدة."}
      </Text>
      {view.kind === "unavailable" && view.target.kind === "detail" ? <Pressable accessibilityRole="button" style={button}
        onPress={() => controller.back(view)}>
        <Text style={{ color: theme.interactiveText }}>العودة إلى الطلبات</Text>
      </Pressable> : null}
    </>}
  </View>;
}

export default function MerchantOrdersScreen({ access, actorId, stores }: Readonly<{
  access: MerchantWorkspaceAccess; actorId: string; stores: MerchantDSHStanding["stores"];
}>) {
  const { theme } = useMobileAppearance();
  const [selected, select] = useState<string>();
  const store = stores.find(item => item.id === selected) ?? (stores.length === 1 ? stores[0] : undefined);
  return <View style={{ gap: 12 }}>
    <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 20, fontWeight: "700" }}>طلبات المتجر</Text>
    {stores.length === 0 ? <Text style={{ color: theme.colorSecondary }}>لا يوجد متجر متاح.</Text> : null}
    {stores.length > 1 ? stores.map(item => <Pressable key={item.id} accessibilityRole="button"
      accessibilityState={{ selected: item.id === store?.id }} onPress={() => select(item.id)}
      style={{ minHeight: 44, justifyContent: "center", borderWidth: 1, borderColor: theme.borderColor, borderRadius: 10, paddingHorizontal: 12,
        backgroundColor: item.id === store?.id ? theme.actionSoft : theme.surface }}>
      <Text style={{ color: theme.color }}>{item.name}</Text>
    </Pressable>) : null}
    {store ? <StoreOrders key={JSON.stringify([actorId, store.id])} access={access} actorId={actorId} storeId={store.id} /> : null}
    <Text style={{ color: theme.colorSecondary }}>عرض الطلبات ومراحل التجهيز فقط. أوامر تغيير الحالة غير متاحة بعد.</Text>
  </View>;
}
