import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import type { Metadata } from "expo-router/server";
import OrderScreen from "../../../src/features/orders/order-screen";
import type { OrderTarget } from "../../../src/features/orders/order-view";

const pageTitle = "بثواني — طلباتي";
const target: OrderTarget = { kind: "list" };

export function generateMetadata(): Metadata {
  return { title: pageTitle };
}

export default function OrdersScreen() {
  return <><WebDocumentTitle title={pageTitle} /><OrderScreen target={target} /></>;
}
