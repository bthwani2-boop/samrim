import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import type { Metadata } from "expo-router/server";
import Screen from "../src/features/multi-store-checkout/multi-store-checkout-screen";

const pageTitle = "بثواني — إتمام الطلب متعدد المتاجر";

export function generateMetadata(): Metadata {
  return { title: pageTitle };
}

export default function TitledRoute() {
  return <><WebDocumentTitle title={pageTitle} /><Screen /></>;
}
