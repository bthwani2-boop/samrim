import { bindRouteFocus } from "@bthwani/device-readiness/route-foreground";
import type { CaptainStanding, NotificationKind } from "@bthwani/dsh";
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
import type { CaptainSessionView } from "../src/features/access/captain-session";
import CaptainProtectedRoute, { useCaptainWorkspace } from "../src/features/access/protected-route";
import { acknowledgeCaptainNotification, readCaptainNotifications } from "../src/features/notifications/inbox-transport";

const pageTitle = "بثواني — إشعارات الكابتن";

export function generateMetadata(): Metadata {
  return { title: pageTitle };
}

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
  const { actorId: sessionActor, role, sessionExpiresAt } = session;
  useFocusEffect(useCallback(() => {
    const expected: CaptainStanding = { actorId, version, status: "APPROVED" };
    const initiating: CaptainSessionView = { actorId: sessionActor, role, sessionExpiresAt };
    let active = false;
    const inbox = createNotificationInbox({
      actorId, active: () => active,
      read: (signal, _actor, after) => readCaptainNotifications(signal, expected, initiating, familyId, after),

      acknowledge: (signal, _actor, id) => acknowledgeCaptainNotification(signal, expected, initiating, familyId, id),

    }, setState);
    owner.current = inbox;
    const dispose = bindRouteFocus(Platform.OS, AppState, {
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
  }, [actorId, version, sessionActor, role, sessionExpiresAt, familyId]));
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
      <CaptainInbox standing={workspace.standing} session={workspace.session} familyId={workspace.familyId} />
      <Link href="/home" style={{ color: theme.interactiveText, fontSize: 17 }}>العودة إلى الرئيسية</Link>
    </ScrollView>
  </SafeAreaView>;
}

export default function CaptainNotificationsRoute() {
  return (
    <>
      <WebDocumentTitle title={pageTitle} />
      <CaptainProtectedRoute><CaptainNotificationsScreen /></CaptainProtectedRoute>
    </>
  );
}
