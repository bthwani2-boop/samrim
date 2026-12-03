import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import type { Metadata } from "expo-router/server";
import Screen from "../src/features/insights/insights-screen";

// The existing protected activity route uses the canonical reporting presentation.
const pageTitle = "بثواني — نشاط المتجر";

export function generateMetadata(): Metadata {
  return { title: pageTitle };
}

export default function TitledRoute() {
  return <><WebDocumentTitle title={pageTitle} /><Screen /></>;
}
