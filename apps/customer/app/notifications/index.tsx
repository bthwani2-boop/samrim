import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import CustomerNotificationsScreen from "../../src/features/notifications/notifications-screen";

const pageTitle = "بثواني — الإشعارات";

export default function NotificationsRoute() {
  return (
    <>
      <WebDocumentTitle title={pageTitle} />
      <CustomerNotificationsScreen />
    </>
  );
}
