import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import type { Metadata } from "expo-router/server";
import MerchantIdentityGate from "../src/features/access/identity-gate";

const pageTitle = "بثواني — التاجر";

export function generateMetadata(): Metadata {
  return { title: pageTitle, description: "بوابة التاجر في بثواني." };
}

export default function MerchantEntry() {
  return <><WebDocumentTitle title={pageTitle} /><MerchantIdentityGate /></>;
}
