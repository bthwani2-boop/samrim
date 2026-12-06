import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import type { Metadata } from "expo-router/server";
import MerchantIdentityGate from "../src/features/access/identity-gate";

const pageTitle = "بثواني — الحساب والإعدادات";
export function generateMetadata(): Metadata { return { title: pageTitle }; }

export default function MerchantRoute() {
  return <><WebDocumentTitle title={pageTitle} /><MerchantIdentityGate section="account" /></>;
}
