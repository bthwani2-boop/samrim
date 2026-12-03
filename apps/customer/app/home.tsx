import { Redirect } from "expo-router";
import type { Metadata } from "expo-router/server";

// Preserve the historical /home deep link without creating another Home screen.
const pageTitle = "بثواني — الرئيسية";

export function generateMetadata(): Metadata {
  return { title: pageTitle };
}

export default function LegacyHomeRoute() {
  return <Redirect href="/" />;
}
