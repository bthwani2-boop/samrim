import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import type { Metadata } from "expo-router/server";
import MerchantCapabilityScreen from "../../../src/components/merchant-capability-screen";

const pageTitle = "بثواني — المنتجات";

export function generateMetadata(): Metadata {
  return { title: pageTitle };
}

export default function MerchantSectionRoute() {
  return <><WebDocumentTitle title={pageTitle} /><MerchantCapabilityScreen title="المنتجات" message="كتالوج المتجر وأسعاره ومخزونه لا يُعدَّل إلا عبر DSH وبصلاحية متجر محددة." /></>;
}
