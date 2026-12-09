import { useMobileAppearance } from "@bthwani/expo-experience/appearance";
import AppearancePreferences from "@bthwani/expo-experience/appearance-preferences";
import { type Href, Link } from "expo-router";
import { Pressable, ScrollView, Text } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import CustomerIdentityGate from "../access/identity-gate";
import FavoriteStores from "../stores/favorite-stores";

const accountDestinations = [
  { label: "محفظتي", href: "/wallet" },
  { label: "سلال التسوق المحفوظة", href: "/multi-store-checkout" },
  { label: "عناويني", href: "/addresses" },
  { label: "تغيير مدينة التسوّق", href: { pathname: "/stores", params: { chooseCity: "1" } } },
] satisfies readonly { label: string; href: Href }[];

// The Identity gate owns live session admission and sign-out.
export default function AccountScreen() {
  const { theme } = useMobileAppearance();
  return (
    <SafeAreaView edges={["top", "left", "right"]} style={{ flex: 1, backgroundColor: theme.background }}>
      <ScrollView contentContainerStyle={{
        width: "100%", maxWidth: 720, alignSelf: "center", padding: 16, gap: 16,
      }}>
        <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 26, fontWeight: "700" }}>حسابي</Text>
        {accountDestinations.map(({ label, href }) => (
          <Link key={label} href={href} asChild>
            <Pressable accessibilityRole="link" style={{
              minHeight: 44, justifyContent: "center", padding: 12, borderRadius: 10,
              backgroundColor: theme.actionSoft,
            }}>
              <Text style={{
                color: theme.interactiveText,
                fontWeight: "400",
              }}>{label}</Text>
            </Pressable>
          </Link>
        ))}
        <CustomerIdentityGate account><FavoriteStores /></CustomerIdentityGate>
        <AppearancePreferences />
      </ScrollView>
    </SafeAreaView>
  );
}
