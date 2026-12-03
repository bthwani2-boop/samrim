import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import type { Metadata } from "expo-router/server";
import MerchantIdentityGate from "../src/features/access/identity-gate";

const pageTitle = "بثواني — الانضمام كتاجر";

export function generateMetadata(): Metadata {
  return { title: pageTitle };
}

export default function MerchantApplication() {
  return <><WebDocumentTitle title={pageTitle} /><MerchantIdentityGate mode="join" /></>;
}
