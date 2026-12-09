import { WebDocumentTitle } from "@bthwani/expo-experience/navigation";
import OrderScreen from "../../../src/features/orders/order-screen";
import type { OrderTarget } from "../../../src/features/orders/order-view";

const pageTitle = "بثواني — طلباتي";
const target: OrderTarget = { kind: "list" };

export default function OrdersScreen() {
  return <><WebDocumentTitle title={pageTitle} /><OrderScreen target={target} /></>;
}
