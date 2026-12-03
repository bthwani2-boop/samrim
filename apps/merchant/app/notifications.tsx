import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import type { Metadata } from "expo-router/server";
import MerchantCapabilityScreen from "../src/components/merchant-capability-screen";

const pageTitle = "بثواني — الإشعارات";

export function generateMetadata(): Metadata {
  return { title: pageTitle };
}

export default function NotificationsInbox() {
  return <><WebDocumentTitle title={pageTitle} /><MerchantCapabilityScreen title="الإشعارات" message="تُعرض الإشعارات الخاصة بالتاجر بعد التحقق من هوية المستلم ونطاق المتجر." /></>;
}
