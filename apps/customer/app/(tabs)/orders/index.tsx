import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import type { Metadata } from "expo-router/server";
import CapabilityUnavailableScreen from "../../../src/components/capability-unavailable-screen";

const pageTitle = "بثواني — طلباتي";

export function generateMetadata(): Metadata {
  return { title: pageTitle };
}

export default function OrdersScreen() {
  return <><WebDocumentTitle title={pageTitle} /><CapabilityUnavailableScreen title="طلباتي" message="لا يمكن عرض سجل طلبات حسابك حاليًا." /></>;
}
