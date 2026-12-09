import { bindRouteForeground } from "@bthwani/device-readiness/route-foreground";
import type { CaptainStanding, NotificationKind } from "@bthwani/dsh";
import { useMobileAppearance } from "@bthwani/expo-experience/appearance";
import { NotificationInboxPanel } from "@bthwani/expo-experience/notification-inbox";
import { createNotificationInbox, emptyNotificationInbox, type InboxState } from "@bthwani/expo-experience/notification-inbox-state";
import { DeviceNotificationSettings } from "@bthwani/expo-experience/notification-settings";
import { identitySessionClock } from "@bthwani/identity";
import { Link, useFocusEffect } from "expo-router";
import { useCallback, useRef, useState } from "react";
import { AppState, Platform, ScrollView, Text } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import type { CaptainSessionView } from "../access/captain-session";
import { useCaptainWorkspace } from "../access/protected-route";
import { acknowledgeCaptainNotification, readCaptainNotifications, registerCaptainPushDevice } from "./inbox-transport";

const titles: Record<NotificationKind, string> = {
  CAPTAIN_STANDING_APPROVED: "تم اعتماد طلب الكابتن",
  CAPTAIN_STANDING_SUSPENDED: "تم تعليق اعتماد الكابتن",
  CAPTAIN_STANDING_REVOKED: "تم إلغاء اعتماد الكابتن",
  ORDER_READY: "اكتمل تجهيز الطلب",
};

function CaptainInbox({ standing, session, familyId }: Readonly<{ standing: CaptainStanding; session: CaptainSessionView; familyId: string | undefined }>) {
  const [state, setState] = useState<InboxState<NotificationKind>>(emptyNotificationInbox);
  const owner = useRef<ReturnType<typeof createNotificationInbox<NotificationKind>> | null>(null);
  const { actorId, version } = standing;

  useFocusEffect(useCallback(() => {
    const expected: CaptainStanding = { actorId, version, status: "APPROVED" };
    return bindRouteForeground(Platform.OS, AppState, active => {
      const inbox = createNotificationInbox({
        actorId, active, expiryNow: identitySessionClock(session),
        read: (signal, _actor, after) => readCaptainNotifications(signal, expected, session, familyId, after),
        acknowledge: (signal, _actor, id) => acknowledgeCaptainNotification(signal, expected, session, familyId, id),
      }, setState);
      owner.current = inbox;
      return {
        sync: inbox.sync,
        hide: inbox.hide,
        stop() {
          owner.current = null;
          inbox.stop();
        },
      };
    });
  }, [actorId, version, session, familyId]));
  return <NotificationInboxPanel state={state} owner={owner.current} titles={titles} testIdPrefix="captain"
    description="يتضمن الصندوق قرارات اعتماد الكابتن. إشعارات المهام والطلبات والإرسال إلى الجهاز غير مفعّلة." />;
}

export default function CaptainNotificationsScreen() {
  const { theme } = useMobileAppearance();
  const workspace = useCaptainWorkspace();
  if (!workspace) return null;
  return <SafeAreaView style={{ flex: 1, backgroundColor: theme.background }}>
    <ScrollView contentContainerStyle={{ padding: 24, gap: 16, maxWidth: 760, width: "100%", alignSelf: "center" }}>
      <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 26, fontWeight: "700" }}>الإشعارات</Text>
      <DeviceNotificationSettings
        testIdPrefix="captain"
        onRegisterPushDevice={async (token, signal) => {
          await registerCaptainPushDevice(signal, workspace.standing, workspace.session, workspace.familyId, token);
        }}
      />
      <CaptainInbox standing={workspace.standing} session={workspace.session} familyId={workspace.familyId} />
      <Link href="/home" style={{ color: theme.interactiveText, fontSize: 17 }}>العودة إلى الرئيسية</Link>
    </ScrollView>
  </SafeAreaView>;
}
