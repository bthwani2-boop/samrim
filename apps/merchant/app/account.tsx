import Screen from "@bthwani/tamagui-config/appearance-preferences";
import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import type { Metadata } from "expo-router/server";

// Expo Router route; access is enforced by the existing parent boundary where applicable.
const pageTitle = "بثواني — حساب التاجر";

export function generateMetadata(): Metadata {
  return { title: pageTitle };
}

export default function TitledRoute() {
  return <><WebDocumentTitle title={pageTitle} /><Screen /></>;
}
