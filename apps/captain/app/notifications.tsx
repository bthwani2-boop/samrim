import { DeviceNotificationSettings } from "@bthwani/tamagui-config/notification-settings";
import CaptainCapabilityScreen from "../src/components/captain-capability-screen";
import CaptainProtectedRoute from "../src/features/access/protected-route";

export default function CaptainNotificationsRoute() {
  return (
    <CaptainProtectedRoute>
      <CaptainCapabilityScreen title="الإشعارات" message="إشعارات المهام والمراسلات غير متاحة حتى تفعيل خدمة DSH." returnTo="/home">
        <DeviceNotificationSettings testIdPrefix="captain" />
      </CaptainCapabilityScreen>
    </CaptainProtectedRoute>
  );
}
