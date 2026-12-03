import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import type { Metadata } from "expo-router/server";
import MerchantCapabilityScreen from "../../src/components/merchant-capability-screen";

const pageTitle = "بثواني — صلاحيات المتجر";

export function generateMetadata(): Metadata {
  return { title: pageTitle };
}

export default function StoreAccess() {
  return <><WebDocumentTitle title={pageTitle} /><MerchantCapabilityScreen title="صلاحيات المتجر" message="Identity يثبت الهوية وDSH يقرر صلاحيات المتجر المحدد." /></>;
}
