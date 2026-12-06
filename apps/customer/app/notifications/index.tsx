import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import type { Metadata } from "expo-router/server";
import CustomerNotificationsScreen from "../../src/features/notifications/notifications-screen";

const pageTitle = "بثواني — الإشعارات";

export function generateMetadata(): Metadata {
  return { title: pageTitle };
}

export default function NotificationsRoute() {
  return (
    <>
      <WebDocumentTitle title={pageTitle} />
      <CustomerNotificationsScreen />
    </>
  );
}
