import { bindNativeDeviceFocus } from "@bthwani/device-readiness/route-foreground";
import { type CaptainStanding, listActorNotifications, markActorNotificationRead, type NotificationKind } from "@bthwani/dsh";
import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import { NotificationInboxPanel } from "@bthwani/tamagui-config/notification-inbox";
import { createNotificationInbox, emptyNotificationInbox, type InboxState } from "@bthwani/tamagui-config/notification-inbox-state";
import { DeviceNotificationSettings } from "@bthwani/tamagui-config/notification-settings";
import { Link, useFocusEffect } from "expo-router";
import { useCallback, useRef, useState } from "react";
import { AppState, Platform, ScrollView, Text } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { withVerifiedCaptainOwner } from "../src/features/access/admission-transport";
import CaptainProtectedRoute, { useCaptainWorkspace } from "../src/features/access/protected-route";

const titles: Record<NotificationKind, string> = {
  CAPTAIN_STANDING_APPROVED: "تم اعتماد طلب الكابتن",
  CAPTAIN_STANDING_SUSPENDED: "تم تعليق اعتماد الكابتن",
  CAPTAIN_STANDING_REVOKED: "تم إلغاء اعتماد الكابتن",
  ORDER_READY: "اكتمل تجهيز الطلب",
};

function CaptainInbox({ standing }: Readonly<{ standing: CaptainStanding }>) {
  const [state, setState] = useState<InboxState<NotificationKind>>(emptyNotificationInbox);
  const owner = useRef<ReturnType<typeof createNotificationInbox<NotificationKind>> | null>(null);
  const { actorId, version } = standing;
  useFocusEffect(useCallback(() => {
    const expected: CaptainStanding = { actorId, version, status: "APPROVED" };
    let active = false;
    const inbox = createNotificationInbox({
      actorId, active: () => active,
      read: (signal, _actor, after) => withVerifiedCaptainOwner(signal, expected, false,
        (origin, bearer, actor, lifetime) => listActorNotifications(origin, bearer, actor, after, lifetime)),
      acknowledge: (signal, _actor, id) => withVerifiedCaptainOwner(signal, expected, true,
        (origin, bearer, actor, lifetime) => markActorNotificationRead(origin, bearer, actor, id, lifetime)),
    }, setState);
    owner.current = inbox;
    const dispose = bindNativeDeviceFocus(Platform.OS, AppState, {
      focus(initial) {
        function setActive(next: boolean) {
          active = next;
          if (active) inbox.sync();
          else inbox.hide();
        }
        setActive(initial);
        return { setActive, dispose() { active = false; inbox.stop(); } };
      },
    });
    return () => {
      owner.current = null;
      dispose();
    };
  }, [actorId, version]));
  return <NotificationInboxPanel state={state} owner={owner.current} titles={titles} testIdPrefix="captain"
    description="يتضمن الصندوق قرارات اعتماد الكابتن. إشعارات المهام والطلبات والإرسال إلى الجهاز غير مفعّلة." />;
}

function CaptainNotificationsScreen() {
  const { theme } = useMobileAppearance();
  const workspace = useCaptainWorkspace();
  if (!workspace?.standing) return null;
  return <SafeAreaView style={{ flex: 1, backgroundColor: theme.background }}>
    <ScrollView contentContainerStyle={{ padding: 24, gap: 16, maxWidth: 760, width: "100%", alignSelf: "center" }}>
      <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 26, fontWeight: "700" }}>الإشعارات</Text>
      <DeviceNotificationSettings testIdPrefix="captain" />
      <CaptainInbox standing={workspace.standing} />
      <Link href="/home" style={{ color: theme.interactiveText, fontSize: 17 }}>العودة إلى الرئيسية</Link>
    </ScrollView>
  </SafeAreaView>;
}

export default function CaptainNotificationsRoute() {
  return <CaptainProtectedRoute><CaptainNotificationsScreen /></CaptainProtectedRoute>;
}
