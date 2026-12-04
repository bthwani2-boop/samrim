import type { PublicOffer, PublicStore } from "@bthwani/dsh";
import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import { Link } from "expo-router";
import { Pressable, Text, View } from "react-native";
import { formatExactYer } from "../../components/format-exact-yer";
import { summarizeCartPreview } from "../cart/cart-preview";
import type { useStoreCart } from "../cart/use-store-cart";
import type { BrowseParams } from "../location/serviceability";
import { presentCatalogOffer } from "./price-format";
import ProductDetail from "./product-detail";

type StoreCart = ReturnType<typeof useStoreCart>;

export default function StoreProducts({ offers, store, session, ownerOrigin }: Readonly<{
  offers: readonly PublicOffer[];
  ownerOrigin: string;
  store: PublicStore;
  session: StoreCart;
}>) {
  // A verified draft can be edited even while checkout is unavailable.
  const canAdjust = session.cart !== null &&
    store.orderabilityStatus !== "PAUSED" && store.orderabilityStatus !== "CLOSED_BY_SCHEDULE";
  const linesByOffer = new Map(session.cart?.lines.map(line => [line.offerId, line]));
  return <>{offers.map(offer => {
    const presentation = presentCatalogOffer(offer, linesByOffer.get(offer.id));
    return <ProductDetail key={offer.id}
      offer={offer}
      ownerOrigin={ownerOrigin}
      priceText={presentation.priceText}
      quantity={presentation.quantity}
      disabled={session.busy || session.pending}
      {...(canAdjust && offer.available && presentation.canAdjustOffer ? { onAdjust: (direction: -1 | 1) => session.adjust(offer, direction) } : {})} />;
  })}</>;
}

export function StoreCartBar({ storeId, session, fullPage, offer, browse }: Readonly<{
  storeId: string; session: StoreCart; fullPage: boolean; offer?: string | undefined; browse: BrowseParams;
}>) {
  const { theme } = useMobileAppearance();
  const { status, cart, confirm, busy, message, retry } = session;
  if (status === "idle" || (status === "ready" && !(cart?.lines.length || confirm || message))) return null;
  const summary = cart && summarizeCartPreview(cart.lines);
  return <View testID="store-cart-bar" style={{ paddingHorizontal: 18, paddingVertical: 10, borderTopWidth: 1,
    borderColor: theme.borderColor, backgroundColor: theme.surface, gap: 8 }}>
    {message ? <Text accessibilityRole="alert" style={{ color: theme.warningText }}>{message}</Text> : null}
    {status === "loading" ? <Text accessibilityLiveRegion="polite" style={{ color: theme.colorSecondary }}>جارٍ التحقق من السلة.</Text> : null}
    {status === "signed-out" ? <Link href={{ pathname: "/login", params: {
      ...browse, returnTo: fullPage ? "/storefront/[storeId]" : "/store/[id]", storeId, ...(offer === undefined ? {} : { offer }),
    } }} style={{ color: theme.interactiveText, minHeight: 44 }}>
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
