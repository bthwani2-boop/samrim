import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import type { Metadata } from "expo-router/server";
import CapabilityUnavailableScreen from "../../src/components/capability-unavailable-screen";

const pageTitle = "بثواني — المحتوى الترويجي";

export function generateMetadata(): Metadata {
  return { title: pageTitle };
}

export default function DiscoveryContentRoute() {
  return <><WebDocumentTitle title={pageTitle} /><CapabilityUnavailableScreen title="المحتوى الترويجي" message="وجهة الفيديو أو العرض يجب أن تتحقق من صلاحية النشر والربط بالمتجر أو المنتج لدى DSH." /></>;
}
