import { getPublicOffer, getPublicStore, listPublicOffers, normalizePublicSearch, type PublicOffer, type PublicStoreDetail as StoreReceipt } from "@bthwani/dsh";
import { useMobileAppearance } from "@bthwani/expo-experience/appearance";
import { Link, useLocalSearchParams } from "expo-router";
import * as React from "react";
import { ActivityIndicator, Platform, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { customerOwnerConfiguration } from "../access/owner-configuration";
import { createPublicPageAccess } from "../access/public-page-access";
import { usePublicPage } from "../access/use-public-page-access";
import StoreCartBar from "../cart/store-cart-bar";
import { useStoreCart } from "../cart/use-store-cart";
import { serviceCityLabel } from "../location/service-city-label";
import FavoriteStores from "./favorite-stores";
import { describeStoreOrderability } from "./orderability";
import { capturePublicSearchDraft, INVALID_PUBLIC_SEARCH_MESSAGE, readStoreBrowseScope } from "./store-browse";
import { readLinkedOffer, resolvePublicStoreDetail } from "./store-detail-loader";
import StoreOffers from "./store-offers";
import StoreShareButton from "./store-share-button";

type Props = Readonly<{ storeID: string; fullPage?: boolean }>;
type RouteScope = Readonly<{
  id: string;
  fullPage: boolean;
  browse: ReturnType<typeof readStoreBrowseScope>["scope"];
  linkedOffer: string | undefined;
}>;

function StoreDetailFrame({ id, fullPage, browse, linkedOffer, children, footer }: Omit<RouteScope, "linkedOffer"> & {
  linkedOffer: string | null | undefined;
  children: React.ReactNode;
  footer?: React.ReactNode;
}) {
  const { theme } = useMobileAppearance();
  const browseParams = browse.city ? browse : {};
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: theme.background }}>
      <ScrollView contentContainerStyle={{ padding: 18, maxWidth: fullPage ? 1200 : 800, width: "100%", alignSelf: "center", gap: 14 }}>
        <Link href={browse.city ? { pathname: "/stores", params: browse } : "/stores"}
          style={{ color: theme.interactiveText }}>العودة للمتاجر</Link>
        {linkedOffer !== undefined ? <Link href={fullPage
          ? { pathname: "/storefront/[storeId]", params: { ...browseParams, storeId: id } }
          : { pathname: "/store/[id]", params: { ...browseParams, id } }}
          style={{ color: theme.interactiveText }}>عرض جميع عروض المتجر</Link> : null}
        {children}
      </ScrollView>
      {footer}
    </SafeAreaView>
  );
}

export default function PublicStoreDetail({ storeID: id, fullPage = false }: Props) {
  const params = useLocalSearchParams<{ city?: string | string[]; q?: string | string[]; vertical?: string | string[]; mode?: string | string[]; offer?: string | string[] }>();
  const { scope: browse } = readStoreBrowseScope(params, "");
  const linkedOffer = readLinkedOffer(params.offer);
  const { theme } = useMobileAppearance();
  // A rejected route has no owner-read lifetime and cannot be repaired by retrying it.
  if (linkedOffer === null) {
    return <StoreDetailFrame id={id} fullPage={fullPage} browse={browse} linkedOffer={null}>
      <Text testID="store-error" accessibilityRole="alert" style={{ color: theme.dangerText }}>رابط العرض غير صالح.</Text>
    </StoreDetailFrame>;
  }
  return <AdmittedStoreDetail key={JSON.stringify([id, fullPage, linkedOffer ?? null])}
    id={id} fullPage={fullPage} browse={browse} linkedOffer={linkedOffer} />;
}

function AdmittedStoreDetail({ id, fullPage, browse, linkedOffer }: RouteScope) {
  const browseParams = browse.city ? browse : {};
  const { theme } = useMobileAppearance();
  const api = customerOwnerConfiguration.publicDshOrigin;
  // Route q describes the Store directory, not an Offer search within this Store.
  const [{ draft, query }, setSearch] = React.useState({ draft: "", query: "" });
  const owner = React.useMemo(() => createPublicPageAccess<PublicOffer, StoreReceipt>({
    async first(signal) {
      const result = await resolvePublicStoreDetail(
        getPublicStore(api, id, signal, { includeProfile: fullPage }),
        linkedOffer === undefined
          ? listPublicOffers(api, id, { query, signal, limit: 20 })
          : getPublicOffer(api, id, linkedOffer, signal).then(offer => ({ items: [offer] })),
      );
      return { context: result.store, items: result.offers, nextCursor: result.nextCursor,
        revision: result.offersRevision, error: result.offersError };
    },
    next: (cursor, signal) => listPublicOffers(api, id, { query, cursor, limit: 20, signal }),
    key: item => item.id,
  }), [id, query, linkedOffer, fullPage]);
  const page = usePublicPage(owner);
  const visible = {
    store: page.context, offers: page.items, loading: page.loading, more: page.loadingMore,
    cursor: page.nextCursor, error: page.context ? undefined : page.error,
    offersError: page.context ? page.error : undefined,
  };
  const cartSession = useStoreCart(visible.store?.id);
  // A verified draft may be edited even while checkout is unavailable.
  const canAdjustCart = cartSession.cart !== null && visible.store !== undefined &&
    visible.store.orderabilityStatus !== "PAUSED" && visible.store.orderabilityStatus !== "CLOSED_BY_SCHEDULE";
  const textStyle = { color: theme.color };
  const availability = visible.store ? describeStoreOrderability(visible.store) : undefined;
  const more = () => owner.more(page);
  const refresh = () => owner.refresh(page);
  const admittedDraft = normalizePublicSearch(draft);
  const submitSearch = () => {
    if (admittedDraft === null) return;
    setSearch({ draft, query: admittedDraft });
    if (admittedDraft === query) refresh();
  };
  return (
    <StoreDetailFrame id={id} fullPage={fullPage} browse={browse} linkedOffer={linkedOffer}
      footer={visible.store ? <StoreCartBar storeId={id} session={cartSession} loginHref={{ pathname: "/login", params: {
        ...browseParams, returnTo: fullPage ? "/storefront/[storeId]" : "/store/[id]", storeId: id,
        ...(linkedOffer === undefined ? {} : { offer: linkedOffer }),
      } }} /> : null}>
        {!visible.error && linkedOffer === undefined ? <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
          <TextInput testID="offers-search" accessibilityLabel="البحث في عروض المتجر" placeholder="ابحث في عروض هذا المتجر"
            placeholderTextColor={theme.colorSecondary} value={draft} returnKeyType="search"
            onChangeText={value => setSearch({ draft: capturePublicSearchDraft(value), query })}
            onSubmitEditing={submitSearch}
            style={{ ...textStyle, flexGrow: 1, minWidth: 160, minHeight: 44, padding: 10,
              borderWidth: 1, borderColor: theme.borderColor, borderRadius: 10 }} />
          <Pressable accessibilityRole="button" accessibilityLabel="تنفيذ البحث في عروض المتجر" onPress={submitSearch}
            disabled={admittedDraft === null} accessibilityState={{ disabled: admittedDraft === null }}
            style={{ minHeight: 44, padding: 12, borderWidth: 1, borderColor: theme.borderColor, borderRadius: 10 }}>
            <Text style={{ color: theme.interactiveText }}>بحث</Text>
          </Pressable>
          {draft || query ? <Pressable accessibilityRole="button" accessibilityLabel="مسح البحث في عروض المتجر"
            onPress={() => setSearch({ draft: "", query: "" })}
            style={{ minHeight: 44, padding: 12, justifyContent: "center" }}>
            <Text style={{ color: theme.interactiveText }}>مسح البحث</Text>
          </Pressable> : null}
        </View> : null}
        {!visible.error && linkedOffer === undefined && admittedDraft === null ? <Text testID="offers-search-error" accessibilityRole="alert"
          style={{ ...textStyle, color: theme.dangerText }}>{INVALID_PUBLIC_SEARCH_MESSAGE}</Text> : null}
        {visible.loading ? <ActivityIndicator accessibilityLabel="جارٍ تحميل المتجر" color={theme.actionBackground} /> : null}
        {visible.store ? <>
          <Text accessibilityRole="header" testID="store-title" style={{ ...textStyle, fontSize: 26, fontWeight: "700" }}>{visible.store.name}</Text>
          {visible.store.description ? <Text testID="public-store-description"
            style={{ color: theme.colorSecondary, lineHeight: 24, textAlign: "auto" }}>
            {visible.store.description}
          </Text> : null}
          <FavoriteStores key={visible.store.id} storeId={visible.store.id} />
          <StoreShareButton key={JSON.stringify([visible.store.id, api])} storeId={visible.store.id} ownerOrigin={api} />
          {!fullPage && Platform.OS === "web" && (linkedOffer === undefined || visible.offers.length > 0) ? (
            <Link href={{ pathname: "/storefront/[storeId]", params: {
              ...browseParams, storeId: id, ...(linkedOffer ? { offer: linkedOffer } : {}),
            } }}
              style={{ color: theme.interactiveText }}>
              {linkedOffer ? "عرض المنتج في موقع المتجر الكامل" : "عرض موقع المتجر الكامل"}
            </Link>
          ) : null}
          <Text style={{ ...textStyle, color: theme.colorSecondary }}>المدينة: {serviceCityLabel(visible.store.cityId)}</Text>
          <Text testID="store-orderability-status" style={{ ...textStyle, color: theme.warningText }}>{availability?.headline}</Text>
          <Text style={{ ...textStyle, color: theme.colorSecondary }}>{availability?.detail}</Text>
          <Text accessibilityRole="header" style={{ ...textStyle, fontSize: 21, fontWeight: "600" }}>العروض المتاحة</Text>
          {visible.offers.length === 0 && !visible.offersError
            ? <Text testID="offers-empty" style={textStyle}>{query ? "لا توجد عروض مطابقة للبحث في هذا المتجر." : "لا توجد عروض متاحة الآن."}</Text> : null}
          {visible.offersError ? <View style={{ gap: 8 }}>
            <Text testID="offers-error" accessibilityRole="alert" style={{ ...textStyle, color: theme.dangerText }}>
              {visible.offersError === "STALE_CURSOR" || visible.offersError === "INVALID_CURSOR"
                ? "تغيّرت عروض المتجر. أعد تحميلها لعرض الأسعار الحالية."
                : "تعذّر تحميل بعض العروض. بيانات المتجر لا تزال متاحة."}
            </Text>
            <Pressable accessibilityRole="button" accessibilityLabel="إعادة تحميل عروض المتجر"
              onPress={() => visible.cursor ? more() : refresh()}
              style={{ padding: 14, borderWidth: 1, borderColor: theme.borderColor, borderRadius: 10 }}>
              <Text style={{ color: theme.interactiveText, textAlign: "center" }}>إعادة تحميل العروض</Text>
            </Pressable>
          </View> : null}
          <StoreOffers offers={visible.offers} ownerOrigin={api} cartLines={cartSession.cart?.lines ?? []}
            adjustmentDisabled={cartSession.busy || cartSession.pending} onAdjust={canAdjustCart ? cartSession.adjust : undefined} />
          {visible.cursor && !visible.offersError ? <Pressable accessibilityRole="button" accessibilityLabel="عرض المزيد من عروض المتجر" onPress={more} disabled={visible.more}
            style={{ padding: 14, borderWidth: 1, borderColor: theme.borderColor, borderRadius: 10 }}>
            <Text style={{ color: theme.interactiveText, textAlign: "center" }}>{visible.more ? "جارٍ التحميل" : "عرض المزيد"}</Text>
          </Pressable> : null}
        </> : null}
        {visible.error ? <>
          <Text testID="store-error" accessibilityRole="alert" style={{ ...textStyle, color: theme.dangerText }}>
            {visible.error === "NOT_FOUND" ? (linkedOffer === undefined ? "المتجر غير منشور أو غير متاح." : "العرض أو المتجر غير منشور أو غير متاح.") : "تعذّر التحقق من بيانات المتجر. حاول مجددًا."}
          </Text>
          <Pressable accessibilityRole="button" onPress={refresh}
            style={{ padding: 14, borderWidth: 1, borderColor: theme.borderColor, borderRadius: 10 }}>
            <Text style={{ color: theme.interactiveText, textAlign: "center" }}>إعادة المحاولة</Text>
          </Pressable>
        </> : null}
    </StoreDetailFrame>
  );
}
