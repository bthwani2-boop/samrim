import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import type { Metadata } from "expo-router/server";
import CapabilityUnavailableScreen from "../src/components/capability-unavailable-screen";

const pageTitle = "بثواني — شحن المحفظة";

export function generateMetadata(): Metadata {
  return { title: pageTitle };
}

export default function WalletCashInRoute() {
  return <><WebDocumentTitle title={pageTitle} /><CapabilityUnavailableScreen title="شحن المحفظة" message="لا نقبل تعليمات شحن أو نعرض نجاح التمويل قبل تحقق WLT من العملية وتسجيلها النهائي." /></>;
}
