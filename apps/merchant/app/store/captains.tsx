import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import type { Metadata } from "expo-router/server";
import MerchantCapabilityScreen from "../../src/components/merchant-capability-screen";

const pageTitle = "بثواني — الكباتن المرتبطون";

export function generateMetadata(): Metadata {
  return { title: pageTitle };
}

export default function CaptainMemberships() {
  return <><WebDocumentTitle title={pageTitle} /><MerchantCapabilityScreen title="الكباتن المرتبطون" message="يحدد DSH أهلية الارتباط والتفويض ولا يمكن استنتاجها من بيانات التطبيق." /></>;
}
