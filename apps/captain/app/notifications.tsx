import { WebDocumentTitle } from "@bthwani/expo-experience/navigation";
import CaptainProtectedRoute from "../src/features/access/protected-route";
import CaptainNotificationsScreen from "../src/features/notifications/notifications-screen";

const pageTitle = "بثواني — إشعارات الكابتن";

export default function CaptainNotificationsRoute() {
  return (
    <>
      <WebDocumentTitle title={pageTitle} />
      <CaptainProtectedRoute><CaptainNotificationsScreen /></CaptainProtectedRoute>
    </>
  );
}
