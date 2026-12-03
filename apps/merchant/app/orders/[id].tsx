import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import type { Metadata } from "expo-router/server";
import MerchantCapabilityScreen from "../../src/components/merchant-capability-screen";

const pageTitle = "بثواني — تفاصيل الطلب";

export function generateMetadata(): Metadata {
  return { title: pageTitle };
}

export default function OrderDetailScreen() {
  return <><WebDocumentTitle title={pageTitle} /><MerchantCapabilityScreen title="تفاصيل الطلب" message="يُتحقق من حق عرض هذا الطلب لدى DSH قبل إظهار معلوماته." /></>;
}
