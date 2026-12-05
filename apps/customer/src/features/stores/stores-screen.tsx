import { listMarketplaceOffers, listPublicStores, listPublicVerticals, type MarketplaceOffer, normalizePublicSearch, type PublicPage, type PublicStore, type PublicVertical } from "@bthwani/dsh";
import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import { createRadioGroup } from "@bthwani/tamagui-config/radio-group";
import { Link, useLocalSearchParams, useRouter } from "expo-router";
import * as React from "react";
import { ActivityIndicator, Text as NativeText, Platform, Pressable, ScrollView, TextInput, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { formatExactYer } from "../../components/format-exact-yer";
import { customerOwnerConfiguration } from "../access/owner-configuration";
import { mergePublicPage, publicFailureCode, retainsPublicContinuation } from "../discovery/public-page";
import ServiceCityScope from "../location/service-city-scope";
import { capturePublicSearchDraft, INVALID_PUBLIC_SEARCH_MESSAGE, publicVerticalLabel, readStoreBrowseScope, serviceCityLabel } from "../location/serviceability";
import { describeStoreOrderability } from "./orderability";

const INITIAL_CITY = customerOwnerConfiguration.initialCity;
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
  const api = customerOwnerConfiguration.publicDshOrigin;
  const router = useRouter();
  const params = useLocalSearchParams<{ city?: string | string[]; q?: string | string[]; vertical?: string | string[]; mode?: string | string[]; chooseCity?: string | string[] }>();
  const { city: cityId, q: query, vertical = "", mode = "stores" } = readStoreBrowseScope(params, INITIAL_CITY);
  const chooseCity = params.chooseCity === "1";
  const [showCityPicker, setShowCityPicker] = React.useState(chooseCity);
  const [draft, setDraft] = React.useState({ query, value: query });
  const draftQuery = draft.query === query ? draft.value : query;
  React.useEffect(() => {
    setDraft(previous => previous.query === query ? previous : { query, value: query });
  }, [query]);
  React.useEffect(() => {
    if (chooseCity) setShowCityPicker(true);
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
  const visibleVerticals: VerticalState = verticalState.scope === verticalScope ? verticalState :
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
  const visible: PageState = state.scope === scope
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
  const browseParams = { city: cityId, ...(mode === "offers" ? { mode } : {}), ...(query ? { q: query } : {}), ...(vertical ? { vertical } : {}) };
  const admittedDraft = normalizePublicSearch(draftQuery);
  const submitSearch = () => {
    if (admittedDraft !== null) router.setParams({ q: admittedDraft || undefined });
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
  const scrollRef = React.useRef<React.ComponentRef<typeof ScrollView>>(null);
  const openCity = () => {
    scrollRef.current?.scrollTo({ y: 0, animated: true });
    setShowCityPicker(true);
  };
  const closeCityPicker = (nextCity?: string) => {
    if (nextCity !== undefined && nextCity !== cityId) {
      router.setParams({ city: nextCity, vertical: undefined, chooseCity: undefined });
    } else if (chooseCity) {
      router.setParams({ chooseCity: undefined });
    }
    setShowCityPicker(false);
  };
  const clearFilters = () => {
    setDraft({ query, value: "" });
    router.setParams({ q: undefined, vertical: undefined });
  };
  const resultTitle = mode === "offers" ? "المنتجات" : "المتاجر";
  const modeRadio = createRadioGroup({
    values: ["stores", "offers"] as const, selected: mode, web: Platform.OS === "web",
    onSelect: value => router.setParams({ mode: value === "offers" ? value : undefined }),
  });
  const verticalRadio = createRadioGroup({
    values: ["", ...visibleVerticals.items.map(item => item.id)], selected: vertical,
    web: Platform.OS === "web",
    canSelect: () => renderedVerticalGeneration === verticalGeneration.current,
    onSelect: value => {
      if (!value || visibleVerticals.items.some(item => item.id === value)) {
        router.setParams({ vertical: value || undefined });
      }
    },
  });
  const panelStyle = { padding: 14, borderRadius: 16, borderWidth: 1, borderColor: theme.borderColor,
    backgroundColor: theme.surface, gap: 12 } as const;
  const sectionTitleStyle = { color: theme.color, fontWeight: "700", fontSize: 20 } as const;
  type ActionOptions = Readonly<{
    testID?: string; accessibilityLabel?: string; disabled?: boolean; primary?: boolean;
    stretch?: boolean; compact?: boolean;
  }>;
  const action = (title: string, onPress: () => void, options: ActionOptions = {}) => (
    <Pressable accessibilityRole="button" testID={options.testID}
      accessibilityLabel={options.accessibilityLabel} accessibilityState={{ disabled: Boolean(options.disabled) }}
      disabled={options.disabled} onPress={onPress}
      style={{ minHeight: 44, minWidth: options.compact ? 0 : 88, paddingVertical: 10, paddingHorizontal: 14,
        borderWidth: 1, borderRadius: 10, alignItems: "center", justifyContent: "center",
        opacity: options.disabled ? 0.5 : 1,
        ...(options.stretch ? { flexGrow: 1, flexBasis: 112 } : {}),
        borderColor: options.primary ? theme.actionBackground : theme.borderColor,
        backgroundColor: options.primary ? theme.actionBackground : theme.surface }}>
      <NativeText style={{ color: options.primary ? theme.onAction : theme.interactiveText,
        fontWeight: "700", textAlign: "center" }}>{title}</NativeText>
    </Pressable>
  );

  return (
    <SafeAreaView edges={variant === "home" ? ["top", "left", "right"] : ["top", "bottom", "left", "right"]}
      style={{ flex: 1, backgroundColor: theme.background }}>
      <ScrollView ref={scrollRef} keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ width: "100%", maxWidth: 1120, alignSelf: "center", padding: 16, gap: 16 }}>
        <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center",
          flexWrap: "wrap", gap: 8 }}>
          <View style={{ flex: 1, minWidth: 140 }}>
            <NativeText role="heading" aria-level={1} style={{ fontSize: 26, fontWeight: "800", color: theme.color }}>
              {variant === "home" ? "بثواني" : "تصفّح السوق"}
            </NativeText>
            {action(`${serviceCityLabel(cityId)} ▾`, openCity,
              { accessibilityLabel: `تغيير مدينة التسوّق، ${serviceCityLabel(cityId)}`, compact: true })}
          </View>
          <View style={{ alignItems: "flex-end", gap: 8 }}>
            <Link href="/notifications" asChild>
              <Pressable accessibilityRole="link" style={{ minHeight: 44, justifyContent: "center" }}>
                <NativeText style={{ color: theme.interactiveText, fontWeight: "600" }}>الإشعارات</NativeText>
              </Pressable>
            </Link>
            {action("تحديث", refresh, { testID: "stores-refresh" })}
          </View>
        </View>
        <View style={panelStyle}>
          {showCityPicker ? <>
            <NativeText role="heading" aria-level={2} style={{ ...sectionTitleStyle, fontSize: 18 }}>
              اختر مدينة التسوّق
            </NativeText>
            <ServiceCityScope key={api} origin={api} currentCity={cityId} onApply={closeCityPicker} />
            {action("العودة للبحث", () => closeCityPicker())}
          </> : <>
            <NativeText role="heading" aria-level={2} style={sectionTitleStyle}>ماذا تبحث عنه اليوم؟</NativeText>
            <View accessibilityRole="radiogroup" accessibilityLabel="نوع نتائج البحث"
              style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              {(["stores", "offers"] as const).map(value => {
                const label = value === "stores" ? "متاجر" : "منتجات";
                const selected = mode === value;
                return <Pressable key={value} {...modeRadio(value)} accessibilityLabel={label}
                  style={{ flexGrow: 1, flexBasis: 112, minHeight: 44, paddingHorizontal: 12,
                    borderRadius: 10, borderWidth: 1, justifyContent: "center",
                    borderColor: selected ? theme.interactiveText : theme.borderColor,
                    backgroundColor: selected ? theme.actionSoft : theme.surface }}>
                  <NativeText style={{ color: selected ? theme.interactiveText : theme.color,
                    fontWeight: "600", textAlign: "center" }}>{modeRadio.label(value, label)}</NativeText>
                </Pressable>;
              })}
            </View>
            <View style={{ gap: 8 }}>
              <TextInput testID="stores-search" accessibilityLabel={mode === "offers" ? "البحث باسم المنتج" : "البحث باسم المتجر"}
                placeholder={mode === "offers" ? "ابحث باسم المنتج" : "ابحث باسم المتجر"}
                placeholderTextColor={theme.colorSecondary}
                value={draftQuery} onChangeText={value => setDraft({ query, value: capturePublicSearchDraft(value) })}
                returnKeyType="search" onSubmitEditing={submitSearch}
                style={{ minHeight: 48, color: theme.color, borderColor: theme.borderColor, borderWidth: 1,
                  backgroundColor: theme.background, borderRadius: 10, paddingHorizontal: 12, fontSize: 16 }} />
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                {action("عرض النتائج", submitSearch, { disabled: admittedDraft === null, primary: true, stretch: true })}
                {query ? action("مسح البحث", () => {
                  setDraft({ query, value: "" }); router.setParams({ q: undefined });
                }, { stretch: true }) : null}
              </View>
              {admittedDraft === null ? <NativeText testID="stores-search-error" accessibilityRole="alert"
                style={{ color: theme.dangerText }}>{INVALID_PUBLIC_SEARCH_MESSAGE}</NativeText> : null}
            </View>
          </>}
        </View>
        <View style={{ gap: 8 }}>
          <NativeText role="heading" aria-level={2} style={{ ...sectionTitleStyle, fontSize: 18 }}>
            تصفّح حسب النشاط
          </NativeText>
          {visibleVerticals.loading ? <ActivityIndicator accessibilityLabel="جارٍ تحميل أنواع المتاجر"
            color={theme.actionBackground} /> : null}
          <View accessibilityRole="radiogroup" accessibilityLabel="نوع النشاط"
            style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <Pressable {...verticalRadio("")} testID="vertical-filter-clear"
              accessibilityLabel="كل أنواع المتاجر"
              style={{ minWidth: 88, minHeight: 44, paddingHorizontal: 12, borderRadius: 10, borderWidth: 1,
                justifyContent: "center", borderColor: !vertical ? theme.interactiveText : theme.borderColor,
                backgroundColor: !vertical ? theme.actionSoft : theme.surface }}>
              <NativeText style={{ color: !vertical ? theme.interactiveText : theme.color,
                fontWeight: "600", textAlign: "center" }}>{verticalRadio.label("", "الكل")}</NativeText>
            </Pressable>
            {visibleVerticals.items.map(item => {
              const label = `${publicVerticalLabel(item.id)} (${item.storeCount})`;
              const selected = vertical === item.id;
              return <Pressable key={item.id} {...verticalRadio(item.id)}
                testID={`vertical-option-${item.id}`} accessibilityLabel={label}
                style={{ minWidth: 88, minHeight: 44, paddingHorizontal: 12, borderRadius: 10,
                  borderWidth: 1, justifyContent: "center",
                  borderColor: selected ? theme.interactiveText : theme.borderColor,
                  backgroundColor: selected ? theme.actionSoft : theme.surface }}>
                <NativeText style={{ color: selected ? theme.interactiveText : theme.color,
                  fontWeight: "600", textAlign: "center" }}>{verticalRadio.label(item.id, label)}</NativeText>
              </Pressable>;
            })}
          </View>
          {visibleVerticals.cursor && !visibleVerticals.error ?
            action(visibleVerticals.loadingMore ? "جاري التحميل" : "أنواع أخرى", loadMoreVerticals,
              { testID: "vertical-options-more", disabled: visibleVerticals.loadingMore }) : null}
          {visibleVerticals.error ? action("تعذّر تحميل الأنواع — إعادة المحاولة",
            () => setVerticalRetry(value => value + 1), { testID: "vertical-options-retry" }) : null}
          {!visibleVerticals.loading && !visibleVerticals.error && !visibleVerticals.items.length ?
            <NativeText style={{ color: theme.colorSecondary }}>لا توجد أنواع متاجر متاحة لهذه المدينة حاليًا.</NativeText> : null}
        </View>
        <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center",
          flexWrap: "wrap", gap: 8 }}>
          <NativeText role="heading" aria-level={2} style={sectionTitleStyle}>{resultTitle}</NativeText>
          <Link href={variant === "home" ? { pathname: "/stores", params: browseParams } :
            { pathname: "/", params: browseParams }} asChild>
            <Pressable accessibilityRole="link" style={{ minHeight: 44, minWidth: 112, justifyContent: "center",
              paddingHorizontal: 8 }}>
              <NativeText style={{ color: theme.interactiveText, fontWeight: "700" }}>
                {variant === "home" ? (mode === "offers" ? "جميع المنتجات" : "جميع المتاجر") : "الرئيسية"}
              </NativeText>
            </Pressable>
          </Link>
        </View>
        {visible.loading ? <ActivityIndicator accessibilityLabel={`جارٍ تحميل ${resultTitle}`}
          color={theme.actionBackground} /> : null}
        {!visible.loading && !visible.items.length && !visible.error ? <View style={panelStyle}>
          <NativeText style={{ color: theme.color, fontSize: 18, fontWeight: "700" }}>لا توجد نتائج حاليًا</NativeText>
          <NativeText testID="stores-empty" accessibilityLiveRegion="polite" style={{ color: theme.colorSecondary }}>
            {mode === "offers" ? "لا توجد منتجات متاحة مطابقة لاختيارك." :
              query || vertical ? "لا توجد متاجر مطابقة لاختيارك." : "لا توجد متاجر منشورة لهذه المدينة حاليًا."}
          </NativeText>
          {query || vertical ? action("مسح البحث والتصنيف", clearFilters,
            { testID: "stores-clear-empty-filters" }) : action("اختيار مدينة أخرى", openCity)}
        </View> : null}
        {visible.items.map(store => {
          if ("offer" in store) {
            const { offer, storeName } = store;
            return <Link key={offer.id}
              href={{ pathname: "/store/[id]", params: { ...browseParams, id: offer.storeId, offer: offer.id } }} asChild>
              <Pressable testID={`marketplace-offer-${offer.id}`} accessibilityRole="link">
                <View style={panelStyle}>
                  <NativeText style={{ color: theme.color, fontSize: 18, fontWeight: "700" }}>{offer.name}</NativeText>
                  <NativeText style={{ color: theme.colorSecondary }}>{storeName}</NativeText>
                  <NativeText style={{ color: theme.color, fontWeight: "700" }}>
                    {`${formatExactYer(String(offer.priceYer))} ريال يمني — سعر عرض`}
                  </NativeText>
                </View>
              </Pressable>
            </Link>;
          }
          const availability = describeStoreOrderability(store);
          return <Link key={store.id}
            href={{ pathname: "/store/[id]", params: { ...browseParams, id: store.id } }} asChild>
            <Pressable testID={`store-${store.id}`} accessibilityRole="link"
              accessibilityLabel={`عرض المتجر ${store.name}`}>
              <View style={panelStyle}>
                <NativeText style={{ color: theme.color, fontSize: 19, fontWeight: "700" }}>{store.name}</NativeText>
                <NativeText style={{ color: theme.colorSecondary }}>{publicVerticalLabel(store.verticalId)}</NativeText>
                <NativeText testID={`availability-status-${store.id}`}
                  style={{ color: theme.warningText }}>{availability.headline}</NativeText>
                {store.orderabilityStatus === "OPEN_FOR_ORDERS" ?
                  <NativeText style={{ color: theme.colorSecondary }}>{availability.detail}</NativeText> : null}
                <NativeText style={{ color: theme.interactiveText, fontWeight: "700" }}>تصفّح المتجر</NativeText>
              </View>
            </Pressable>
          </Link>;
        })}
        {visible.error ? <View style={panelStyle}>
          <NativeText testID="stores-error" accessibilityRole="alert" style={{ color: theme.dangerText }}>
            {message(visible.error)}
          </NativeText>
          {visible.error !== "DSH_ENDPOINT_NOT_CONFIGURED" ?
            action("إعادة المحاولة", () => setRetry(value => value + 1)) : null}
        </View> : null}
        {visible.cursor && !visible.error ? action(visible.loadingMore ? "جارٍ التحميل" : "عرض المزيد",
          loadMore, { disabled: visible.loadingMore }) : null}
      </ScrollView>
    </SafeAreaView>
  );
}
