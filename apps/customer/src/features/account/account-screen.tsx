import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import AppearancePreferences from "@bthwani/tamagui-config/appearance-preferences";
import { type Href, Link } from "expo-router";
import { Pressable, ScrollView, Text } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import FavoriteStores from "../discovery/favorite-stores";

const accountDestinations = [
  { label: "إدارة جلسة الحساب", href: { pathname: "/login", params: { returnTo: "/account" } }, primary: true },
  { label: "محفظتي", href: "/wallet" },
  { label: "سلال التسوق المحفوظة", href: "/multi-store-checkout" },
  { label: "عناويني", href: "/addresses" },
  { label: "تغيير مدينة التسوّق", href: { pathname: "/stores", params: { chooseCity: "1" } } },
] satisfies readonly { label: string; href: Href; primary?: boolean }[];

// This screen is navigation, not a session assertion. The existing Identity
// gate owns authentication, recovery and sign-out for the selected account.
export default function AccountScreen() {
  const { theme } = useMobileAppearance();
  return (
    <SafeAreaView edges={["top", "left", "right"]} style={{ flex: 1, backgroundColor: theme.background }}>
      <ScrollView contentContainerStyle={{
        width: "100%", maxWidth: 720, alignSelf: "center", padding: 16, gap: 16,
      }}>
        <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 26, fontWeight: "700" }}>حسابي</Text>
        {accountDestinations.map(({ label, href, primary }) => (
          <Link key={label} href={href} asChild>
            <Pressable accessibilityRole="link" style={{
              minHeight: 44, justifyContent: "center", padding: 12, borderRadius: 10,
              backgroundColor: primary ? theme.actionBackground : theme.actionSoft,
            }}>
              <Text style={{
                color: primary ? theme.onAction : theme.interactiveText,
                fontWeight: primary ? "700" : "400",
              }}>{label}</Text>
            </Pressable>
          </Link>
        ))}
        <FavoriteStores />
        <AppearancePreferences />
      </ScrollView>
    </SafeAreaView>
  );
}
