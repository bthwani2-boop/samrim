import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import type { Metadata } from "expo-router/server";
import CaptainCapabilityScreen from "../src/components/captain-capability-screen";
import CaptainProtectedRoute from "../src/features/access/protected-route";

const pageTitle = "بثواني — عروض التوصيل";

export function generateMetadata(): Metadata {
  return { title: pageTitle };
}

export default function CaptainOffersRoute() {
  return (
    <>
      <WebDocumentTitle title={pageTitle} />
      <CaptainProtectedRoute>
        <CaptainCapabilityScreen title="عروض التوصيل" message="ستظهر العروض المرسلة إليك هنا عند تفعيل الخدمة." returnTo="/home" />
      </CaptainProtectedRoute>
    </>
  );
}
