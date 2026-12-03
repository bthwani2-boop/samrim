import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import type { Metadata } from "expo-router/server";
import PublicStoresScreen from "../../src/features/stores/stores-screen";

const pageTitle = "بثواني — المتاجر";

export function generateMetadata(): Metadata {
  return { title: pageTitle };
}

export default function StoresRoute() {
  return <><WebDocumentTitle title={pageTitle} /><PublicStoresScreen /></>;
}
