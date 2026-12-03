import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import type { Metadata } from "expo-router/server";
import Screen from "../../src/features/cart/cart-screen";

const pageTitle = "بثواني — سلة المتجر";

export function generateMetadata(): Metadata {
  return { title: pageTitle };
}

export default function TitledRoute() {
  return <><WebDocumentTitle title={pageTitle} /><Screen /></>;
}
