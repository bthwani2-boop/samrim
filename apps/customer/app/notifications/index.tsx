import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import { Link } from "expo-router";
import { ScrollView, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import CustomerDeviceNotificationSettings from "../../src/features/notifications/device-notification-settings";

export default function NotificationsInbox() {
  const { theme } = useMobileAppearance();
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: theme.background }}>
      <ScrollView contentContainerStyle={{ padding: 24, gap: 16, maxWidth: 720, width: "100%", alignSelf: "center" }}>
        <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 26, fontWeight: "700" }}>الإشعارات</Text>
        <CustomerDeviceNotificationSettings />
        <View style={{ gap: 8, padding: 16, borderWidth: 1, borderColor: theme.borderColor, borderRadius: 14, backgroundColor: theme.surface }}>
          <Text accessibilityRole="alert" testID="capability-not-ready" style={{ color: theme.warningText, fontWeight: "700" }}>إشعارات الحساب غير متاحة حاليًا</Text>
          <Text style={{ color: theme.colorSecondary }}>لم يتم تفعيل صندوق الإشعارات وتحديثات الطلبات لدى DSH.</Text>
        </View>
        <Link href="/" style={{ color: theme.interactiveText, fontSize: 17 }}>العودة للرئيسية</Link>
        <Link href="/stores" style={{ color: theme.interactiveText, fontSize: 17 }}>استعراض المتاجر المتاحة</Link>
      </ScrollView>
    </SafeAreaView>
  );
}
