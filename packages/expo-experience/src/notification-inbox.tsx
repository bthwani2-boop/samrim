import { Button, Column, Text as ExpoText, Host } from "@expo/ui";
import type { ReactNode } from "react";
import { Pressable, Text, useWindowDimensions, View } from "react-native";
import { useMobileAppearance } from "./appearance";
import type { createNotificationInbox, InboxState } from "./notification-inbox-state";

export function NotificationInboxPanel<K extends string>({ state, owner, titles, description, testIdPrefix, recovery }: Readonly<{
  state: InboxState<K>;
  owner: ReturnType<typeof createNotificationInbox<K>> | null;
  titles: Record<K, string>;
  description: string;
  testIdPrefix: string;
  recovery?: ReactNode;
}>) {
  const { theme, themeName } = useMobileAppearance();
  const { fontScale } = useWindowDimensions();
  const view = owner?.isCurrent(state.view) ? state.view : null;
  const actionStyle = { height: Math.max(48, 20 * fontScale + 28), borderRadius: 10 };
  // Per-item actions retain an explicit contextual accessible name, distinct from their short visible
  // label. The current universal Button API does not expose that separate accessibility property.
  const markStyle = { minHeight: 48, padding: 12, borderWidth: 1, borderColor: theme.borderColor,
    borderRadius: 10, justifyContent: "center" as const };

  return <View testID={testIdPrefix + "-notification-inbox"} style={{ gap: 12, padding: 16,
    borderWidth: 1, borderColor: theme.borderColor, borderRadius: 14, backgroundColor: theme.surface }}>
    <Text accessibilityRole="header" style={{ color: theme.color, fontWeight: "700", fontSize: 18 }}>إشعارات الحساب</Text>
    <Text style={{ color: theme.colorSecondary }}>{description}</Text>
    {view ? <>
      <Text accessibilityLiveRegion="polite" style={{ color: theme.color }}>غير المقروءة: {view.page.unreadCount}</Text>
      {!view.page.items.length ? <Text style={{ color: theme.colorSecondary }}>لا توجد إشعارات في هذه الصفحة.</Text> : null}
      {view.page.items.map(item => <View key={item.id} style={{ gap: 8, padding: 12,
        borderWidth: 1, borderRadius: 10, borderColor: theme.borderColor }}>
        <Text style={{ color: theme.color, fontWeight: "700" }}>{titles[item.kind]}</Text>
        <Text style={{ color: theme.colorSecondary }}>{new Date(item.occurredAt).toLocaleString("ar-YE")}</Text>
        <Text style={{ color: theme.colorSecondary }}>{item.read ? "مقروء" : "غير مقروء"}</Text>
        {!item.read ? <Pressable accessibilityRole="button" accessibilityLabel={titles[item.kind] + " — تحديد كمقروء"}
          onPress={() => void owner?.mark(view, item.id)} style={markStyle}>
          <Text style={{ color: theme.interactiveText }}>تحديد كمقروء</Text>
        </Pressable> : null}
      </View>)}
    </> : state.busy ? <Text accessibilityLiveRegion="polite" style={{ color: theme.colorSecondary }}>جارٍ التحقق من الإشعارات…</Text> : null}
    {state.message ? <Text accessibilityRole="alert" style={{ color: theme.warningText }}>{state.message}</Text> : null}
    <Host colorScheme={themeName} seedColor={theme.brandAction} matchContents={{ vertical: true }} style={{ alignSelf: "stretch" }}>
      <Column spacing={12}>
        {view?.page.nextCursor ? <Button variant="outlined" onPress={() => void owner?.more(view)}
          style={actionStyle} testID={testIdPrefix + "-notifications-more"}>
          <ExpoText textStyle={{ color: theme.interactiveText }}>الإشعارات الأقدم</ExpoText>
        </Button> : null}
        {view?.after ? <Button variant="outlined" onPress={() => void owner?.latest(view)}
          style={actionStyle} testID={testIdPrefix + "-notifications-latest"}>
          <ExpoText textStyle={{ color: theme.interactiveText }}>أحدث الإشعارات</ExpoText>
        </Button> : null}
        <Button variant="outlined" disabled={state.busy} onPress={() => void owner?.refresh()}
          style={actionStyle} testID={testIdPrefix + "-inbox-refresh"}>
          <ExpoText textStyle={{ color: theme.interactiveText }}>تحديث الإشعارات</ExpoText>
        </Button>
      </Column>
    </Host>
    {!view && state.message ? recovery : null}
  </View>;
}
