import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import type { Metadata } from "expo-router/server";
import CapabilityUnavailableScreen from "../../src/components/capability-unavailable-screen";

const pageTitle = "بثواني — تفاصيل الطلب";

export function generateMetadata(): Metadata {
  return { title: pageTitle };
}

export default function OrderDetailScreen() {
  return <><WebDocumentTitle title={pageTitle} /><CapabilityUnavailableScreen title="تفاصيل الطلب" message="التتبع والمحادثة وتحديث الحالة تحتاج تحقق DSH من ملكية الطلب وصلاحيات المشاركين." /></>;
}
