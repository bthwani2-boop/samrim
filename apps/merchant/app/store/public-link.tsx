import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import type { Metadata } from "expo-router/server";
import MerchantCapabilityScreen from "../../src/components/merchant-capability-screen";

const pageTitle = "بثواني — رابط المتجر العام";

export function generateMetadata(): Metadata {
  return { title: pageTitle };
}

export default function StorePublicLinkRoute() {
  return <><WebDocumentTitle title={pageTitle} /><MerchantCapabilityScreen title="لوحة المتجر" message="بيانات المتجر وحالته تعتمد على قراءة موثقة من DSH." /></>;
}
