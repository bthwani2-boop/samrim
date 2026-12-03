import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import type { Metadata } from "expo-router/server";
import MerchantCapabilityScreen from "../../../src/components/merchant-capability-screen";

const pageTitle = "بثواني — إدارة المتجر";

export function generateMetadata(): Metadata {
  return { title: pageTitle };
}

export default function MerchantSectionRoute() {
  return <><WebDocumentTitle title={pageTitle} /><MerchantCapabilityScreen title="إدارة المتجر" message="الإعدادات والموظفون والصلاحيات تتطلب Store محددًا وقرارات Identity وDSH موثقة." /></>;
}
