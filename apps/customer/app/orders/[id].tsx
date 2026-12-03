import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import { useLocalSearchParams } from "expo-router";
import type { Metadata } from "expo-router/server";
import { useMemo } from "react";
import CapabilityUnavailableScreen from "../../src/components/capability-unavailable-screen";
import OrderScreen from "../../src/features/orders/order-screen";
import type { OrderTarget } from "../../src/features/orders/order-view";

const pageTitle = "بثواني — تفاصيل الطلب";

export function generateMetadata(): Metadata {
  return { title: pageTitle };
}

export default function OrderDetailScreen() {
  const { id, storeId } = useLocalSearchParams<{ id?: string; storeId?: string }>();
  const target = useMemo<OrderTarget | null>(() =>
    typeof id === "string" && typeof storeId === "string" ? { kind: "detail", storeId, orderId: id } : null,
    [id, storeId]);
  return <><WebDocumentTitle title={pageTitle} />{target
    ? <OrderScreen key={JSON.stringify(target)} target={target} />
    : <CapabilityUnavailableScreen title="تفاصيل الطلب" message="لا يمكن تحديد الطلب والمتجر. افتح الطلب من سجل طلباتك." />}</>;
}
