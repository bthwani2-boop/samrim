import type { NotificationKind } from "@bthwani/dsh";
import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import { Link, useFocusEffect } from "expo-router";
import { useCallback, useRef, useState } from "react";
import { AppState, Platform, Pressable, ScrollView, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import CustomerDeviceNotificationSettings from "../../src/features/notifications/device-notification-settings";
import { acknowledgeNotification, readNotifications } from "../../src/features/notifications/inbox-transport";
import { createNotificationInbox, emptyNotificationInbox } from "../../src/features/notifications/inbox-view";

const titles: Record<NotificationKind, string> = {
  CAPTAIN_STANDING_APPROVED: "تم اعتماد طلب الكابتن",
  CAPTAIN_STANDING_SUSPENDED: "تم تعليق اعتماد الكابتن",
  CAPTAIN_STANDING_REVOKED: "تم إلغاء اعتماد الكابتن",
};

export default function NotificationsInbox() {
  const { theme } = useMobileAppearance();
  const [state, setState] = useState(emptyNotificationInbox);
  const lifecycle = useRef<ReturnType<typeof createNotificationInbox> | null>(null);

  useFocusEffect(useCallback(() => {
    let interactive = AppState.currentState === "active";
    const owner = createNotificationInbox({
      active: () => Platform.OS === "web"
        ? typeof document !== "undefined" && document.visibilityState === "visible" && document.hasFocus()
        : interactive && AppState.currentState === "active",
      read: readNotifications,
      acknowledge: acknowledgeNotification,
    }, setState);
    lifecycle.current = owner;
    if (Platform.OS === "web") {
      window.addEventListener("focus", owner.sync);
      window.addEventListener("blur", owner.hide);
      document.addEventListener("visibilitychange", owner.sync);
      owner.sync();
      return () => {
        lifecycle.current = null;
        window.removeEventListener("focus", owner.sync);
        window.removeEventListener("blur", owner.hide);
        document.removeEventListener("visibilitychange", owner.sync);
        owner.stop();
      };
    }
    const subscriptions = [
      AppState.addEventListener("change", status => {
        interactive = status === "active";
        if (interactive) owner.sync(); else owner.hide();
      }),
      ...(Platform.OS === "android" ? [
        AppState.addEventListener("blur", () => { interactive = false; owner.hide(); }),
        AppState.addEventListener("focus", () => { interactive = AppState.currentState === "active"; owner.sync(); }),
      ] : []),
    ];
    owner.sync();
    return () => {
      lifecycle.current = null;
      for (const subscription of subscriptions) subscription.remove();
      owner.stop();
    };
  }, []));

  const view = lifecycle.current?.isCurrent(state.view) ? state.view : null;
  const button = { minHeight: 48, padding: 12, borderWidth: 1, borderColor: theme.borderColor, borderRadius: 10, justifyContent: "center" as const };
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: theme.background }}>
      <ScrollView contentContainerStyle={{ padding: 24, gap: 16, maxWidth: 720, width: "100%", alignSelf: "center" }}>
        <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 26, fontWeight: "700" }}>الإشعارات</Text>
        <CustomerDeviceNotificationSettings />
        <View testID="customer-notification-inbox" style={{ gap: 12, padding: 16, borderWidth: 1, borderColor: theme.borderColor, borderRadius: 14, backgroundColor: theme.surface }}>
          <Text accessibilityRole="header" style={{ color: theme.color, fontWeight: "700" }}>إشعارات الحساب</Text>
          <Text style={{ color: theme.colorSecondary }}>يتضمن هذا الصندوق حاليًا قرارات اعتماد الكابتن. تحديثات الطلبات والإرسال إلى الجهاز غير مفعّلة.</Text>
          {view ? <>
            <Text accessibilityLiveRegion="polite" style={{ color: theme.color }}>غير المقروءة: {view.page.unreadCount}</Text>
            {!view.page.items.length ? <Text style={{ color: theme.colorSecondary }}>لا توجد إشعارات في هذه الصفحة.</Text> : null}
            {view.page.items.map(item => (
              <View key={item.id} style={{ gap: 8, borderWidth: 1, borderColor: theme.borderColor, borderRadius: 10, padding: 12 }}>
                <Text style={{ color: theme.color, fontWeight: "700" }}>{titles[item.kind]}</Text>
                <Text style={{ color: theme.colorSecondary }}>{new Date(item.occurredAt).toLocaleString("ar-YE")}</Text>
                <Text style={{ color: theme.colorSecondary }}>{item.read ? "مقروء" : "غير مقروء"}</Text>
                {!item.read ? <Pressable accessibilityRole="button" accessibilityLabel={titles[item.kind] + " — تحديد كمقروء"} onPress={() => void lifecycle.current?.mark(view, item.id)} style={button}>
                  <Text style={{ color: theme.interactiveText }}>تحديد كمقروء</Text>
                </Pressable> : null}
              </View>
            ))}
            {view.page.nextCursor ? <Pressable accessibilityRole="button" onPress={() => void lifecycle.current?.more(view)} style={button}>
              <Text style={{ color: theme.interactiveText }}>الإشعارات الأقدم</Text>
            </Pressable> : null}
            {view.after ? <Pressable accessibilityRole="button" onPress={() => void lifecycle.current?.latest(view)} style={button}>
              <Text style={{ color: theme.interactiveText }}>أحدث الإشعارات</Text>
            </Pressable> : null}
          </> : state.busy ? <Text accessibilityLiveRegion="polite" style={{ color: theme.colorSecondary }}>جارٍ التحقق من الإشعارات…</Text> : null}
          {state.message ? <Text accessibilityRole="alert" style={{ color: theme.warningText }}>{state.message}</Text> : null}
          <Pressable accessibilityRole="button" accessibilityState={{ disabled: state.busy }} disabled={state.busy} onPress={() => void lifecycle.current?.refresh()} style={button}>
            <Text style={{ color: theme.interactiveText }}>تحديث الإشعارات</Text>
          </Pressable>
          {!view && state.message ? <Link href="/account" style={{ color: theme.interactiveText }}>التحقق من الحساب</Link> : null}
        </View>
        <Link href="/" style={{ color: theme.interactiveText, fontSize: 17 }}>العودة للرئيسية</Link>
      </ScrollView>
    </SafeAreaView>
  );
}
