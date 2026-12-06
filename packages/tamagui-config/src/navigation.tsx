import { Link } from "expo-router";
import Head from "expo-router/head";
import { useEffect, useState } from "react";
import { Platform, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { useMobileAppearance } from "./appearance";
import { usesDesktopNavigation } from "./navigation-mode";

export function usePrimaryNavigation() {
  const { theme } = useMobileAppearance();
  const { width } = useWindowDimensions();
  const [hydrated, setHydrated] = useState(false);
  // SSR and the first web render must use the same navigator geometry.
  useEffect(() => setHydrated(true), []);
  const desktop = hydrated && usesDesktopNavigation(Platform.OS, width);

  return {
    desktop,
    screenOptions: {
      headerShown: false,
      // Expo puts the "left" rail first in the row, on the right in RTL Web.
      tabBarPosition: desktop ? "left" : "bottom",
      tabBarVariant: desktop ? "material" : "uikit",
      tabBarLabelPosition: "beside-icon",
      tabBarHideOnKeyboard: true,
      tabBarActiveBackgroundColor: theme.actionSoft,
      tabBarActiveTintColor: theme.interactiveText,
      tabBarInactiveTintColor: theme.colorSecondary,
      tabBarIcon: () => null,
      tabBarIconStyle: { display: "none" },
      tabBarLabel: ({ children, focused }: { children: string; focused: boolean }) => (
        <Text style={{
          color: focused ? theme.interactiveText : theme.colorSecondary,
          fontSize: 14,
          fontWeight: "600",
          textDecorationLine: focused ? "underline" : "none",
        }}>
          {children}
        </Text>
      ),
      tabBarItemStyle: desktop ? { minHeight: 48 } : { minWidth: 48 },
      tabBarStyle: desktop
        ? {
          width: 224,
          minWidth: 224,
          backgroundColor: theme.surface,
          borderColor: theme.borderColor,
          borderLeftWidth: StyleSheet.hairlineWidth,
          borderRightWidth: 0,
        }
        : { backgroundColor: theme.surface, borderTopColor: theme.borderColor },
      sceneStyle: { backgroundColor: theme.background },
    } as const,
  };
}

// Expo Router owns focused client metadata; native screens retain their existing behavior.
export function WebDocumentTitle({ title }: { title: string }) {
  if (Platform.OS !== "web") return null;
  return <Head><title>{title}</title></Head>;
}

// The native unmatched route is recovery, never an application menu.
export function MobileRouteNotFound() {
  const { theme } = useMobileAppearance();
  return (
    <ScrollView testID="mobile-route-not-found" style={{ flex: 1, backgroundColor: theme.background }}
      contentContainerStyle={{ flexGrow: 1, justifyContent: "center", alignItems: "center", padding: 24 }}>
      <WebDocumentTitle title="بثواني — الصفحة غير موجودة" />
      <View style={{ width: "100%", maxWidth: 520, padding: 20, gap: 16,
        backgroundColor: theme.surface, borderColor: theme.borderColor, borderWidth: 1, borderRadius: 16 }}>
        <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 24, fontWeight: "700" }}>
          الصفحة غير موجودة
        </Text>
        <Text style={{ color: theme.colorSecondary }}>الرابط المطلوب غير متاح. يمكنك العودة إلى الصفحة الرئيسية.</Text>
        <Link href="/" replace asChild>
          <Pressable accessibilityRole="link" style={{ minHeight: 48, paddingHorizontal: 12,
            justifyContent: "center", backgroundColor: theme.actionBackground, borderRadius: 10 }}>
            <Text style={{ color: theme.onAction, textAlign: "center", fontWeight: "700" }}>
              العودة إلى الصفحة الرئيسية
            </Text>
          </Pressable>
        </Link>
      </View>
    </ScrollView>
  );
}
