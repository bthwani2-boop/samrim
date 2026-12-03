import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import type { Metadata } from "expo-router/server";
import PublicStoresScreen from "../../src/features/stores/stores-screen";

const pageTitle = "بثواني — الرئيسية";

export function generateMetadata(): Metadata {
  return { title: pageTitle, description: "استعرض المتاجر والعروض المنشورة عبر بثواني." };
}

export default function CustomerHome() {
  return <><WebDocumentTitle title={pageTitle} /><PublicStoresScreen variant="home" /></>;
}
