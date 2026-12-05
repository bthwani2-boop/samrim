import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import type { Metadata } from "expo-router/server";
import CaptainCapabilityScreen from "../../src/components/captain-capability-screen";
import CaptainProtectedRoute from "../../src/features/access/protected-route";

const pageTitle = "بثواني — تفاصيل التوصيل";

export function generateMetadata(): Metadata {
  return { title: pageTitle };
}

export default function CaptainDeliveryDetailRoute() {
  return (
    <>
      <WebDocumentTitle title={pageTitle} />
      <CaptainProtectedRoute>
        <CaptainCapabilityScreen title="تفاصيل التوصيل" message="تظهر تفاصيل المهمة وعنوان التسليم للكابتن المكلّف عند تفعيل الخدمة." returnTo="/home" />
      </CaptainProtectedRoute>
    </>
  );
}
