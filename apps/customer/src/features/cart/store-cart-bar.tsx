import { useMobileAppearance } from "@bthwani/expo-experience/appearance";
import { type Href, Link } from "expo-router";
import { Pressable, Text, View } from "react-native";
import { formatExactYer } from "../../components/format-exact-yer";
import { summarizeCartPreview } from "./cart-preview";
import type { useStoreCart } from "./use-store-cart";

export default function StoreCartBar({ storeId, session, loginHref }: Readonly<{
  storeId: string; session: ReturnType<typeof useStoreCart>; loginHref: Href;
}>) {
  const { theme } = useMobileAppearance();
  const { status, cart, confirm, busy, message, retry } = session;
  if (status === "idle" || (status === "ready" && !(cart?.lines.length || confirm || message))) return null;
  const summary = cart && summarizeCartPreview(cart.lines);
  return <View testID="store-cart-bar" style={{ paddingHorizontal: 18, paddingVertical: 10, borderTopWidth: 1,
    borderColor: theme.borderColor, backgroundColor: theme.surface, gap: 8 }}>
    {message ? <Text accessibilityRole="alert" style={{ color: theme.warningText }}>{message}</Text> : null}
    {status === "loading" ? <Text accessibilityLiveRegion="polite" style={{ color: theme.colorSecondary }}>جارٍ التحقق من السلة.</Text> : null}
    {status === "signed-out" ? <Link href={loginHref} style={{ color: theme.interactiveText, minHeight: 44 }}>
      تسجيل الدخول لإضافة المنتجات إلى السلة
    </Link> : null}
    {status === "unavailable" ? <View style={{ gap: 8 }}>
      <Text accessibilityRole="alert" style={{ color: theme.dangerText }}>تعذّر التحقق من سلة المتجر.</Text>
      <Pressable accessibilityRole="button" onPress={retry} style={{ minHeight: 44, justifyContent: "center" }}>
        <Text style={{ color: theme.interactiveText }}>إعادة المحاولة</Text>
      </Pressable>
    </View> : null}
    {confirm ? <Pressable accessibilityRole="button" disabled={busy} onPress={confirm}
      style={{ minHeight: 44, justifyContent: "center" }}>
      <Text style={{ color: theme.interactiveText }}>{busy ? "جارٍ التحقق…" : "تحقق من آخر تعديل"}</Text>
    </Pressable> : null}
    {cart && (cart.lines.length > 0 || confirm) ? (
      <Link href={{ pathname: "/cart/[storeId]", params: { storeId } }} asChild>
        <Pressable accessibilityRole="link" style={{ minHeight: 48, padding: 12, flexDirection: "row", flexWrap: "wrap",
          alignItems: "center", justifyContent: "space-between", backgroundColor: theme.actionBackground, borderRadius: 10, gap: 6 }}>
          <Text style={{ color: theme.onAction, fontWeight: "700" }}>مراجعة السلة</Text>
          {summary && cart.lines.length > 0 ? <Text style={{ color: theme.onAction }}>
            {summary.unavailableLines === 0
              ? `${formatExactYer(summary.availableSubtotalYer)} ريال يمني`
              : "راجع توفر المنتجات"}
          </Text> : null}
        </Pressable>
      </Link>
    ) : null}
  </View>;
}
