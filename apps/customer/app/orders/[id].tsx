import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import { useLocalSearchParams } from "expo-router";
import type { Metadata } from "expo-router/server";
import { useMemo } from "react";
import OrderScreen, { InvalidOrderDetail } from "../../src/features/orders/order-screen";
import { readOrderDetailTarget } from "../../src/features/orders/order-view";

const pageTitle = "بثواني — تفاصيل الطلب";

export function generateMetadata(): Metadata {
  return { title: pageTitle };
}

export default function OrderDetailScreen() {
  const { id, storeId } = useLocalSearchParams<{ id?: string | string[]; storeId?: string | string[] }>();
  const target = useMemo(() => readOrderDetailTarget(id, storeId), [id, storeId]);
  return <><WebDocumentTitle title={pageTitle} />{target
    ? <OrderScreen key={JSON.stringify(target)} target={target} />
    : <InvalidOrderDetail />}</>;
}
