import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import type { Metadata } from "expo-router/server";
import MerchantCapabilityScreen from "../../src/components/merchant-capability-screen";

const pageTitle = "بثواني — الأسعار والمخزون";

export function generateMetadata(): Metadata {
  return { title: pageTitle };
}

export default function QuickPrices() {
  return <><WebDocumentTitle title={pageTitle} /><MerchantCapabilityScreen title="الأسعار والمخزون" message="لا تتغير الأسعار أو كميات المخزون إلا بعد تحقق DSH وتأكيد الحفظ." /></>;
}
