import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import type { Metadata } from "expo-router/server";
import MerchantCapabilityScreen from "../../src/components/merchant-capability-screen";

const pageTitle = "بثواني — العروض";

export function generateMetadata(): Metadata {
  return { title: pageTitle };
}

export default function PromotionsScreen() {
  return <><WebDocumentTitle title={pageTitle} /><MerchantCapabilityScreen title="العروض" message="إنشاء العروض أو نشرها يخضع لصلاحيات DSH وشروط العرض." /></>;
}
