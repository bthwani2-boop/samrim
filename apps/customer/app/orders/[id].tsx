import { WebDocumentTitle } from "@bthwani/expo-experience/navigation";
import { useLocalSearchParams } from "expo-router";
import { useMemo } from "react";
import OrderScreen, { InvalidOrderDetail } from "../../src/features/orders/order-screen";
import { readOrderDetailTarget } from "../../src/features/orders/order-view";

const pageTitle = "بثواني — تفاصيل الطلب";

export default function OrderDetailScreen() {
  const { id, storeId } = useLocalSearchParams<{ id?: string | string[]; storeId?: string | string[] }>();
  const target = useMemo(() => readOrderDetailTarget(id, storeId), [id, storeId]);
  return <><WebDocumentTitle title={pageTitle} />{target
    ? <OrderScreen key={JSON.stringify(target)} target={target} />
    : <InvalidOrderDetail />}</>;
}
