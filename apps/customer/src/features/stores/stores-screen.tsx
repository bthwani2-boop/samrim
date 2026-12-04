import { listMarketplaceOffers, listPublicStores, listPublicVerticals, type MarketplaceOffer, normalizePublicSearch, type PublicPage, type PublicStore, type PublicVertical } from "@bthwani/dsh";
import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import { Link, useLocalSearchParams } from "expo-router";
import * as React from "react";
import { ActivityIndicator, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { formatExactYer } from "../../components/format-exact-yer";
import { mergePublicPage, publicFailureCode, retainsPublicContinuation } from "../discovery/public-page";
import ServiceCityScope from "../location/service-city-scope";
import { capturePublicSearchDraft, INVALID_PUBLIC_SEARCH_MESSAGE, publicVerticalLabel, readStoreBrowseScope, serviceCityLabel } from "../location/serviceability";
import { describeStoreOrderability } from "./orderability";

const INITIAL_CITY = process.env.EXPO_PUBLIC_DSH_CITY_ID ?? "sanaa";
type BrowseItem = PublicStore | MarketplaceOffer;
type PageState = { scope: string; loading: boolean; loadingMore: boolean; items: BrowseItem[]; revision?: number; cursor?: string | undefined; error?: string | undefined };
type VerticalState = { scope: string; loading: boolean; loadingMore: boolean; items: PublicVertical[]; revision?: number; cursor?: string | undefined; error?: string | undefined };
function browseItemId(item: BrowseItem): string {
  return "offer" in item ? item.offer.id : item.id;
}
function readBrowsePage(api: string, city: string, mode: "stores" | "offers", options: Parameters<typeof listPublicStores>[2]): Promise<PublicPage<BrowseItem>> {
  return mode === "offers" ? listMarketplaceOffers(api, city, options) : listPublicStores(api, city, options);
}
function isCursorRejection(code?: string) {
  return code === "STALE_CURSOR" || code === "INVALID_CURSOR";
}

function message(code?: string) {
  if (isCursorRejection(code)) return "تغيّرت البيانات. أعد تحميل النتائج.";
  if (code === "DSH_ENDPOINT_NOT_CONFIGURED") return "خدمة الاكتشاف غير متاحة حاليًا.";
  if (code === "INVALID_SEARCH") return INVALID_PUBLIC_SEARCH_MESSAGE;
  return "تعذّر تحميل النتائج. تحقّق من الاتصال وحاول مجددًا.";
}
type Props = Readonly<{ variant?: "home" | "directory" }>;

export default function PublicStoresScreen({ variant = "directory" }: Props) {
  const { theme } = useMobileAppearance();
  const api = (process.env.EXPO_PUBLIC_DSH_API_URL ?? "");
  const params = useLocalSearchParams<{ city?: string | string[]; q?: string | string[]; vertical?: string | string[]; mode?: string | string[]; chooseCity?: string | string[] }>();
  const initial = readStoreBrowseScope(params, INITIAL_CITY);
  const initialMode = initial.mode ?? "stores";
  const [mode, setMode] = React.useState<"stores" | "offers">(initialMode);
  const [cityId, setCityId] = React.useState(initial.city);
  const chooseCity = params.chooseCity === "1";
  const [showCityPicker, setShowCityPicker] = React.useState(chooseCity);
  const [showSearch, setShowSearch] = React.useState(!chooseCity && (variant === "directory" || Boolean(initial.q)));
  const [draftQuery, setDraftQuery] = React.useState(initial.q);
  const [query, setQuery] = React.useState(initial.q);
  const [vertical, setVertical] = React.useState(initial.vertical ?? "");
  const routeScope = JSON.stringify([initial.city, initial.q, initial.vertical ?? "", initialMode]);
  const [appliedRouteScope, setAppliedRouteScope] = React.useState(routeScope);
  React.useEffect(() => {
    if (appliedRouteScope === routeScope) return;
    setMode(initialMode);
    setCityId(initial.city);
    setDraftQuery(initial.q);
    setQuery(initial.q);
    setVertical(initial.vertical ?? "");
    setAppliedRouteScope(routeScope);
  }, [appliedRouteScope, routeScope, initial.city, initial.q, initial.vertical, initialMode]);
  React.useEffect(() => {
    if (chooseCity) { setShowCityPicker(true); setShowSearch(false); }
  }, [chooseCity]);
  const verticalScope = JSON.stringify([api, cityId]);
  const [verticalRetry, setVerticalRetry] = React.useState(0);
  const [verticalState, setVerticalState] = React.useState<VerticalState>({
    scope: "", loading: true, loadingMore: false, items: [],
  });
  const verticalGeneration = React.useRef(0);
  const verticalAbort = React.useRef<AbortController | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Retry intentionally refreshes the same DSH city classification.
  React.useEffect(() => {
    const current = ++verticalGeneration.current;
    const abort = new AbortController();
    verticalAbort.current?.abort();
    verticalAbort.current = abort;
    setVerticalState({ scope: verticalScope, loading: true, loadingMore: false, items: [] });
    listPublicVerticals(api, cityId, { limit: 20, signal: abort.signal })
      .then(page => {
        if (!abort.signal.aborted && verticalGeneration.current === current) {
          setVerticalState({ scope: verticalScope, loading: false, loadingMore: false,
            items: page.items, cursor: page.nextCursor, revision: page.revision });
        }
      }).catch((error: unknown) => {
        if (!abort.signal.aborted && verticalGeneration.current === current) {
          setVerticalState({ scope: verticalScope, loading: false, loadingMore: false,
            items: [], error: publicFailureCode(error) });
        }
      });
    return () => { verticalGeneration.current++; verticalAbort.current?.abort(); };
  }, [api, cityId, verticalScope, verticalRetry]);
  const visibleVerticals: VerticalState = appliedRouteScope === routeScope && verticalState.scope === verticalScope ? verticalState :
    { scope: verticalScope, loading: true, loadingMore: false, items: [] };
  const renderedVerticalGeneration = verticalGeneration.current;
  const loadMoreVerticals = async () => {
    if (!visibleVerticals.cursor || visibleVerticals.loading || visibleVerticals.loadingMore ||
      renderedVerticalGeneration !== verticalGeneration.current) return;
    const cursor = visibleVerticals.cursor;
    // Consume this rendered continuation before it can cancel a newer owner read.
    const current = ++verticalGeneration.current;
    const abort = new AbortController();
    verticalAbort.current?.abort();
    verticalAbort.current = abort;
    setVerticalState(old => old.scope === verticalScope ? { ...old, loadingMore: true, error: undefined } : old);
    try {
      const page = await listPublicVerticals(api, cityId, { cursor, limit: 20, signal: abort.signal });
      if (abort.signal.aborted || current !== verticalGeneration.current) return;
      setVerticalState(old => {
        if (old.scope !== verticalScope) return old;
        const items = mergePublicPage(old.items, old.revision, cursor, page, item => item.id);
        if (items === null) {
          return { scope: verticalScope, loading: false, loadingMore: false, items: [], error: "STALE_CURSOR" };
        }
        return { ...old, loadingMore: false,
          items, cursor: page.nextCursor,
          revision: page.revision, error: undefined };
      });
    } catch (error) {
      if (abort.signal.aborted || current !== verticalGeneration.current) return;
      const code = publicFailureCode(error);
      setVerticalState(old => old.scope !== verticalScope ? old : !retainsPublicContinuation(code)
        ? { scope: verticalScope, loading: false, loadingMore: false, items: [], error: code }
        : { ...old, loadingMore: false, error: code });
    }
  };
  const scope = JSON.stringify([api, cityId, query, vertical, mode]);
  const [retry, setRetry] = React.useState(0);
  const [state, setState] = React.useState<PageState>({ scope: "", loading: true, loadingMore: false, items: [] });
  const generation = React.useRef(0);
  const pageAbort = React.useRef<AbortController | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: A retry intentionally reloads the same city from DSH.
  React.useEffect(() => {
    const current = ++generation.current;
    const abort = new AbortController();
    pageAbort.current?.abort();
    pageAbort.current = abort;
    setState({ scope, loading: true, loadingMore: false, items: [] });
    readBrowsePage(api, cityId, mode, { query, ...(vertical ? { verticalId: vertical } : {}), limit: 20, signal: abort.signal })
      .then((page) => {
        if (!abort.signal.aborted && generation.current === current)
          setState({ scope, loading: false, loadingMore: false, items: page.items, cursor: page.nextCursor, revision: page.revision });
      })
      .catch((error: unknown) => {
        if (!abort.signal.aborted && generation.current === current)
          setState({ scope, loading: false, loadingMore: false, items: [], error: publicFailureCode(error) });
      });
    return () => { generation.current++; pageAbort.current?.abort(); };
  }, [api, cityId, query, vertical, mode, scope, retry]);
  const visible: PageState = appliedRouteScope === routeScope && state.scope === scope
    ? state : { scope, loading: true, loadingMore: false, items: [] };
  const renderedGeneration = generation.current;
  const loadMore = async () => {
    if (!visible.cursor || visible.loadingMore || visible.loading ||
      renderedGeneration !== generation.current) return;
    const scopedCity = cityId;
    const current = ++generation.current;
    const abort = new AbortController();
    pageAbort.current?.abort();
    pageAbort.current = abort;
    setState((old) => ({ ...old, loadingMore: true, error: undefined }));
    try {
      const page = await readBrowsePage(api, scopedCity, mode, { query, ...(vertical ? { verticalId: vertical } : {}), cursor: visible.cursor, limit: 20, signal: abort.signal });
      if (generation.current !== current || abort.signal.aborted) return;
      setState((old) => {
        if (old.scope !== scope) return old;
        const items = mergePublicPage(old.items, old.revision, visible.cursor, page, browseItemId);
        if (items === null) {
          // Do not expose a mixed owner snapshot after an invalid continuation.
          return { scope, loading: false, loadingMore: false, items: [], error: "STALE_CURSOR" };
        }
        return { ...old, loadingMore: false, items,
          cursor: page.nextCursor, revision: page.revision };
      });
    } catch (error) {
      if (generation.current !== current || abort.signal.aborted) return;
      const code = publicFailureCode(error);
      setState((old) => {
        if (old.scope !== scope) return old;
        // DSH has rejected the list snapshot. Reload before showing its cards again.
        if (!retainsPublicContinuation(code)) return { scope, loading: false, loadingMore: false, items: [], error: code };
        return { ...old, loadingMore: false, error: code };
      });
    }
  };
  const textStyle = { color: theme.color };
  const buttonStyle = { paddingHorizontal: 12, paddingVertical: 8, minHeight: 44,
    borderRadius: 10, borderWidth: 1, borderColor: theme.borderColor } as const;
  const headerAction = { ...buttonStyle, justifyContent: "center",
    alignItems: "center", backgroundColor: theme.surface } as const;
  const browseParams = { city: cityId, ...(mode === "offers" ? { mode } : {}), ...(query ? { q: query } : {}), ...(vertical ? { vertical } : {}) };
  const admittedDraft = normalizePublicSearch(draftQuery);
  const submitSearch = () => {
    if (admittedDraft !== null) setQuery(admittedDraft);
  };
  const refresh = () => {
    if (renderedGeneration !== generation.current || renderedVerticalGeneration !== verticalGeneration.current) return;
    generation.current++;
    verticalGeneration.current++;
    pageAbort.current?.abort();
    verticalAbort.current?.abort();
    setState({ scope, loading: true, loadingMore: false, items: [] });
    setVerticalState({ scope: verticalScope, loading: true, loadingMore: false, items: [] });
    setRetry(value => value + 1);
    setVerticalRetry(value => value + 1);
  };
  return (
    <SafeAreaView
      edges={variant === "home" ? ["top", "left", "right"] : ["top", "bottom", "left", "right"]}
      style={{ flex: 1, backgroundColor: theme.background }}
    >
      <View style={{ borderBottomWidth: 1, borderBottomColor: theme.borderColor, backgroundColor: theme.surface }}>
        <View style={{ width: "100%", maxWidth: 1120, alignSelf: "center", paddingHorizontal: 16, paddingVertical: 8, gap: 8 }}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <Text accessibilityRole="header" style={{ ...textStyle, fontSize: 22, fontWeight: "800" }}>
              {variant === "home" ? "بثواني" : "متاجر بثواني"}
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              <Pressable accessibilityRole="button" accessibilityLabel={mode === "offers" ? "البحث عن منتج" : "البحث عن متجر"}
                accessibilityState={{ expanded: showSearch }} style={headerAction}
                onPress={() => { setShowSearch(value => !value); setShowCityPicker(false); }}>
                <Text style={{ color: theme.interactiveText, fontWeight: "700" }}>بحث</Text>
              </Pressable>
              <Pressable testID="stores-refresh" accessibilityRole="button"
                accessibilityLabel="تحديث المتاجر والتصنيفات" style={headerAction} onPress={refresh}>
                <Text style={{ color: theme.interactiveText, fontWeight: "700" }}>تحديث</Text>
              </Pressable>
              <Link href="/notifications" asChild>
                <Pressable accessibilityRole="link" style={headerAction}>
                  <Text style={{ color: theme.interactiveText, fontWeight: "700" }}>الإشعارات</Text>
                </Pressable>
              </Link>
            </View>
          </View>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12, alignItems: "center" }}>
            <Pressable accessibilityRole="button" accessibilityState={{ expanded: showCityPicker }}
              accessibilityLabel={`تغيير مدينة التسوّق، ${serviceCityLabel(cityId)}`}
              onPress={() => { setShowCityPicker(value => !value); setShowSearch(false); }}
              style={{ minHeight: 44, justifyContent: "center" }}>
              <Text style={{ color: theme.interactiveText, fontWeight: "600" }}>
                مدينة التسوّق: {serviceCityLabel(cityId)}
              </Text>
            </Pressable>
            {variant === "directory" ? (
              <Link href={{ pathname: "/", params: browseParams }} style={{ color: theme.interactiveText }}>الرئيسية</Link>
            ) : null}
            {query ? <Pressable accessibilityRole="button" style={{ minHeight: 44, justifyContent: "center" }}
              onPress={() => { setDraftQuery(""); setQuery(""); }}>
              <Text style={{ color: theme.interactiveText }}>مسح البحث</Text>
            </Pressable> : null}
          </View>
          {showCityPicker ? <ServiceCityScope key={api} origin={api} currentCity={cityId}
            onApply={nextCity => {
              if (nextCity !== cityId) { setCityId(nextCity); setVertical(""); }
              setShowCityPicker(false);
            }} /> : null}
          {showSearch ? (
            <View style={{ gap: 6 }}>
              <View style={{ flexDirection: "row", gap: 8 }}>
                {(["stores", "offers"] as const).map(value => <Pressable key={value} accessibilityRole="button" accessibilityState={{ selected: mode === value }} onPress={() => setMode(value)} style={{ ...buttonStyle, backgroundColor: mode === value ? theme.actionSoft : theme.surface }}><Text style={textStyle}>{value === "stores" ? "متاجر" : "منتجات"}</Text></Pressable>)}
              </View>
              <View style={{ flexDirection: "row", gap: 8 }}>
                <TextInput testID="stores-search" accessibilityLabel={mode === "offers" ? "البحث باسم المنتج" : "البحث باسم المتجر"} placeholder={mode === "offers" ? "ابحث باسم المنتج" : "ابحث باسم المتجر"}
                  placeholderTextColor={theme.colorSecondary} value={draftQuery}
                  autoFocus={variant === "home" && !initial.q}
                  onChangeText={value => setDraftQuery(capturePublicSearchDraft(value))}
                  returnKeyType="search" onSubmitEditing={submitSearch}
                  style={{ ...buttonStyle, flex: 1, minWidth: 0, color: theme.color }} />
                <Pressable accessibilityRole="button" onPress={submitSearch}
                  disabled={admittedDraft === null} accessibilityState={{ disabled: admittedDraft === null }}
                  style={{ ...buttonStyle, justifyContent: "center", backgroundColor: theme.actionBackground }}>
                  <Text style={{ color: theme.onAction, fontWeight: "700" }}>عرض النتائج</Text>
                </Pressable>
              </View>
              {admittedDraft === null ? <Text testID="stores-search-error" accessibilityRole="alert"
                style={{ ...textStyle, color: theme.dangerText }}>{INVALID_PUBLIC_SEARCH_MESSAGE}</Text> : null}
            </View>
          ) : null}
          <View style={{ gap: 6 }}>
            <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 16, fontWeight: "700" }}>ماذا تريد أن تطلب؟</Text>
            {visibleVerticals.loading ? <ActivityIndicator accessibilityLabel="جاري تحميل أنواع المتاجر" color={theme.actionBackground} /> : null}
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
              <Pressable testID="vertical-filter-clear" accessibilityRole="button"
                accessibilityState={{ selected: !vertical }} accessibilityLabel="كل أنواع المتاجر"
                onPress={() => setVertical("")}
                style={{ ...buttonStyle, backgroundColor: !vertical ? theme.actionSoft : theme.surface }}>
                <Text style={{ color: !vertical ? theme.interactiveText : theme.color }}>الكل</Text>
              </Pressable>
              {visibleVerticals.items.map(item => (
                <Pressable key={item.id} testID={`vertical-option-${item.id}`}
                  accessibilityRole="button" accessibilityState={{ selected: vertical === item.id }}
                  accessibilityLabel={`عرض متاجر ${publicVerticalLabel(item.id)}`}
                  onPress={() => setVertical(item.id)}
                  style={{ ...buttonStyle, backgroundColor: vertical === item.id ? theme.actionSoft : theme.surface }}>
                  <Text style={{ color: vertical === item.id ? theme.interactiveText : theme.color }}>
                    {publicVerticalLabel(item.id)} ({item.storeCount})
                  </Text>
                </Pressable>
              ))}
              {visibleVerticals.cursor && !visibleVerticals.error ? (
                <Pressable testID="vertical-options-more" accessibilityRole="button"
                  disabled={visibleVerticals.loadingMore} onPress={loadMoreVerticals} style={buttonStyle}>
                  <Text style={{ color: theme.interactiveText }}>
                    {visibleVerticals.loadingMore ? "جاري التحميل" : "أنواع أخرى"}
                  </Text>
                </Pressable>
              ) : null}
              {visibleVerticals.error ? (
                <Pressable testID="vertical-options-retry" accessibilityRole="button"
                  onPress={() => setVerticalRetry(value => value + 1)} style={buttonStyle}>
                  <Text style={{ color: theme.interactiveText }}>تعذّر تحميل الأنواع — إعادة المحاولة</Text>
                </Pressable>
              ) : null}
            </View>
            {!visibleVerticals.loading && !visibleVerticals.error && visibleVerticals.items.length === 0
              ? <Text style={{ color: theme.colorSecondary }}>لا توجد أنواع متاجر متاحة لهذه المدينة حاليًا.</Text> : null}
          </View>
        </View>
      </View>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{
        padding: 16, gap: 16, maxWidth: 1120, width: "100%", alignSelf: "center",
      }}>
        {variant === "home" ? (
          <Link href={{ pathname: "/stores", params: browseParams }} asChild>
            <Pressable accessibilityRole="link" style={{ minHeight: 44, justifyContent: "center" }}>
              <Text style={{ color: theme.interactiveText, fontSize: 16, fontWeight: "700" }}>{mode === "offers" ? "جميع المنتجات" : "جميع المتاجر"}</Text>
            </Pressable>
          </Link>
        ) : null}
        {visible.loading ? <ActivityIndicator accessibilityLabel={mode === "offers" ? "جارٍ تحميل المنتجات" : "جارٍ تحميل المتاجر"} color={theme.actionBackground} /> : null}
        {!visible.loading && visible.items.length === 0 && !visible.error ? (
          <View style={{ gap: 8 }}>
            <Text testID="stores-empty" accessibilityLiveRegion="polite" style={textStyle}>
              {mode === "offers" ? "لا توجد منتجات متاحة مطابقة لاختيارك." : query || vertical
                ? "لا توجد متاجر مطابقة لاختيارك."
                : "لا توجد متاجر منشورة لهذه المدينة حاليًا."}
            </Text>
            {query && vertical ? <Pressable testID="stores-clear-empty-filters" accessibilityRole="button"
              onPress={() => { setDraftQuery(""); setQuery(""); setVertical(""); }}
              style={{ ...buttonStyle, alignSelf: "flex-start" }}>
              <Text style={{ color: theme.interactiveText }}>مسح البحث والتصنيف</Text>
            </Pressable> : null}
          </View>
        ) : null}
        {visible.items.map((store) => {
          if ("offer" in store) {
            const { offer, storeName } = store;
            return <Link key={offer.id} href={{ pathname: "/store/[id]", params: { ...browseParams, id: offer.storeId, offer: offer.id } }} asChild>
              <Pressable testID={`marketplace-offer-${offer.id}`} accessibilityRole="link"
                style={{ backgroundColor: theme.surface, borderColor: theme.borderColor, borderWidth: 1, borderRadius: 12, padding: 14, gap: 6 }}>
                <Text style={{ ...textStyle, fontSize: 19, fontWeight: "600" }}>{offer.name}</Text>
                <Text style={{ color: theme.colorSecondary }}>{storeName}</Text>
                <Text style={textStyle}>{formatExactYer(String(offer.priceYer))} ريال يمني — سعر عرض</Text>
              </Pressable>
            </Link>;
          }
          const availability = describeStoreOrderability(store);
          return (
            <Link key={store.id} href={{ pathname: "/store/[id]", params: { ...browseParams, id: store.id } }} asChild>
              <Pressable testID={`store-${store.id}`} accessibilityRole="link"
                accessibilityLabel={`عرض المتجر ${store.name}`}
                style={{ backgroundColor: theme.surface, borderColor: theme.borderColor, borderWidth: 1,
                  borderRadius: 12, padding: 14, gap: 6 }}>
                <Text style={{ ...textStyle, fontSize: 19, fontWeight: "600" }}>{store.name}</Text>
                <Text testID={`availability-status-${store.id}`} style={{ ...textStyle, color: theme.warningText }}>{availability.headline}</Text>
                {store.orderabilityStatus === "OPEN_FOR_ORDERS" ? (
                  <Text style={{ ...textStyle, color: theme.colorSecondary }}>{availability.detail}</Text>
                ) : null}
              </Pressable>
            </Link>
          );
        })}
        {visible.error ? <View style={{ gap: 8, backgroundColor: theme.surface, borderRadius: 12, padding: 16 }}>
          <Text testID="stores-error" accessibilityRole="alert" style={{ ...textStyle, color: theme.dangerText }}>{message(visible.error)}</Text>
          {visible.error !== "DSH_ENDPOINT_NOT_CONFIGURED" ? <Pressable accessibilityRole="button" onPress={() => setRetry((v) => v + 1)} style={{ ...buttonStyle, alignSelf: "flex-start" }}>
            <Text style={{ color: theme.interactiveText, textAlign: "center" }}>إعادة المحاولة</Text>
          </Pressable> : null}
        </View> : null}
        {visible.cursor && !visible.error ? <Pressable accessibilityRole="button" disabled={visible.loadingMore} onPress={loadMore} style={buttonStyle}>
          <Text style={{ color: theme.interactiveText, textAlign: "center" }}>{visible.loadingMore ? "جارٍ التحميل" : "عرض المزيد"}</Text>
        </Pressable> : null}
      </ScrollView>
    </SafeAreaView>
  );
}
