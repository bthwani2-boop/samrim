import { bindRouteForeground } from "@bthwani/device-readiness/route-foreground";
import type { NotificationKind } from "@bthwani/dsh";
import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import { NotificationInboxPanel } from "@bthwani/tamagui-config/notification-inbox";
import { createNotificationInbox, emptyNotificationInbox, type InboxState } from "@bthwani/tamagui-config/notification-inbox-state";
import { DeviceNotificationSettings } from "@bthwani/tamagui-config/notification-settings";
import { Link, useFocusEffect } from "expo-router";
import type { Metadata } from "expo-router/server";
import { useCallback, useRef, useState } from "react";
import { AppState, Platform, ScrollView, Text } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { createCustomerNotificationTransport } from "../../src/features/notifications/inbox-transport";

const titles: Record<NotificationKind, string> = {
  CAPTAIN_STANDING_APPROVED: "تم اعتماد طلب الكابتن",
  CAPTAIN_STANDING_SUSPENDED: "تم تعليق اعتماد الكابتن",
  CAPTAIN_STANDING_REVOKED: "تم إلغاء اعتماد الكابتن",
  ORDER_READY: "اكتمل تجهيز طلبك",
};

const pageTitle = "بثواني — الإشعارات";

export function generateMetadata(): Metadata {
  return { title: pageTitle };
}

export default function NotificationsInbox() {
  const { theme } = useMobileAppearance();
  const [state, setState] = useState<InboxState<NotificationKind>>(emptyNotificationInbox);
  const lifecycle = useRef<ReturnType<typeof createNotificationInbox<NotificationKind>> | null>(null);
  useFocusEffect(useCallback(() => bindRouteForeground(Platform.OS, AppState, active => {
    const transport = createCustomerNotificationTransport();
    const owner = createNotificationInbox({ active, ...transport }, setState);
    lifecycle.current = owner;
    return {
      sync: owner.sync,
      hide: owner.hide,
      stop() {
        lifecycle.current = null;
        owner.stop();
      },
    };
  }), []));
  return <><WebDocumentTitle title={pageTitle} /><SafeAreaView style={{ flex: 1, backgroundColor: theme.background }}>
    <ScrollView contentContainerStyle={{ padding: 24, gap: 16, maxWidth: 720, width: "100%", alignSelf: "center" }}>
      <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 26, fontWeight: "700" }}>الإشعارات</Text>
      <DeviceNotificationSettings testIdPrefix="customer" />
      <NotificationInboxPanel state={state} owner={lifecycle.current} titles={titles} testIdPrefix="customer"
        description="يعرض الصندوق إشعارات جاهزية طلباتك وقرارات الاعتماد المرتبطة بحسابك."
        recovery={<Link href="/account" style={{ color: theme.interactiveText }}>التحقق من الحساب</Link>} />
      <Link href="/" style={{ color: theme.interactiveText, fontSize: 17 }}>العودة للرئيسية</Link>
    </ScrollView>
  </SafeAreaView></>;
}
