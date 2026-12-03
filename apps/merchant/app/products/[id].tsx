import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import type { Metadata } from "expo-router/server";
import MerchantCapabilityScreen from "../../src/components/merchant-capability-screen";

const pageTitle = "بثواني — تحرير المنتج";

export function generateMetadata(): Metadata {
  return { title: pageTitle };
}

export default function ProductEditor() {
  return <><WebDocumentTitle title={pageTitle} /><MerchantCapabilityScreen title="تحرير المنتج" message="إنشاء المنتجات وتعديلها يتطلبان عقد DSH وصلاحيات المتجر." /></>;
}
