import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import type { Metadata } from "expo-router/server";
import MerchantCapabilityScreen from "../../../src/components/merchant-capability-screen";

const pageTitle = "بثواني — الطلبات";

export function generateMetadata(): Metadata {
  return { title: pageTitle };
}

export default function MerchantSectionRoute() {
  return <><WebDocumentTitle title={pageTitle} /><MerchantCapabilityScreen title="الطلبات" message="لا تُعرض طلبات المتجر حتى تُوثق جلسة التاجر وتُثبت صلاحية المتجر والطلب لدى DSH." /></>;
}
