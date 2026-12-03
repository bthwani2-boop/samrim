import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import type { Metadata } from "expo-router/server";
import Screen from "../src/features/access/identity-gate";

const pageTitle = "بثواني — التحقق من الحساب";

export function generateMetadata(): Metadata {
  return { title: pageTitle };
}

export default function TitledRoute() {
  return <><WebDocumentTitle title={pageTitle} /><Screen /></>;
}
