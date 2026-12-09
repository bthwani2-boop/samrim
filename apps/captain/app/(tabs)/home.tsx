import { useMobileAppearance } from "@bthwani/expo-experience/appearance";
import { WebDocumentTitle } from "@bthwani/expo-experience/navigation";
import { Link } from "expo-router";
import { Pressable, Text } from "react-native";
import CaptainHomeScreen from "../../src/features/dispatch/captain-home-screen";
import CaptainDeviceLocationReadiness from "../../src/features/location/device-location-readiness";

const pageTitle = "بثواني — الرئيسية للكابتن";

export default function CaptainHomeRoute() {
  const { theme } = useMobileAppearance();
  return (
    <>
      <WebDocumentTitle title={pageTitle} />
      <CaptainHomeScreen notifications={
        <Link href="/notifications" asChild>
          <Pressable testID="captain-notifications-link" accessibilityRole="link"
            style={{ minHeight: 48, justifyContent: "center", paddingHorizontal: 12,
              borderRadius: 10, borderWidth: 1, borderColor: theme.borderColor }}>
            <Text style={{ color: theme.interactiveText, fontWeight: "600" }}>الإشعارات</Text>
          </Pressable>
        </Link>
      }>
        <CaptainDeviceLocationReadiness />
      </CaptainHomeScreen>
    </>
  );
}
