import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import type { Metadata } from "expo-router/server";
import Screen from "../../src/features/catalog/catalog-import";

// Expo Router route; access is enforced by the existing parent boundary where applicable.
const pageTitle = "بثواني — استيراد المنتجات";

export function generateMetadata(): Metadata {
  return { title: pageTitle };
}

export default function TitledRoute() {
  return <><WebDocumentTitle title={pageTitle} /><Screen /></>;
}
