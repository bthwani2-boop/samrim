import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import type { Metadata } from "expo-router/server";
import MerchantCapabilityScreen from "../../src/components/merchant-capability-screen";

const pageTitle = "بثواني — لوحة المتجر";

export function generateMetadata(): Metadata {
  return { title: pageTitle };
}

export default function StoreOverviewRoute() {
  return <><WebDocumentTitle title={pageTitle} /><MerchantCapabilityScreen title="لوحة المتجر" message="بيانات المتجر وحالته تعتمد على قراءة موثقة من DSH." /></>;
}
