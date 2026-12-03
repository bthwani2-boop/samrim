import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import type { Metadata } from "expo-router/server";
import MerchantCapabilityScreen from "../../../src/components/merchant-capability-screen";

const pageTitle = "بثواني — محفظة التاجر";

export function generateMetadata(): Metadata {
  return { title: pageTitle };
}

export default function MerchantSectionRoute() {
  return <><WebDocumentTitle title={pageTitle} /><MerchantCapabilityScreen title="محفظة التاجر" message="الأرصدة والمستحقات والاتفاقيات المالية يملكها WLT، ولا توجد واجهة مالية قابلة للتفعيل قبل عقوده." /></>;
}
