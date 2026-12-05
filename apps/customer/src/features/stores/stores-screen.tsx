import { listMarketplaceOffers, listPublicStores, listPublicVerticals, type MarketplaceOffer, normalizePublicSearch, type PublicPage, type PublicStore, type PublicVertical } from "@bthwani/dsh";
import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import { Link, useLocalSearchParams, useRouter } from "expo-router";
import * as React from "react";
import { ActivityIndicator, Text as NativeText, Pressable, ScrollView } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Button, Card, Input, RadioGroup, Text, XStack, YStack } from "tamagui";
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
  return (
    <SafeAreaView edges={variant === "home" ? ["top", "left", "right"] : ["top", "bottom", "left", "right"]}
      style={{ flex: 1, backgroundColor: theme.background }}>
      <ScrollView ref={scrollRef} keyboardShouldPersistTaps="handled" contentContainerStyle={{ width: "100%", maxWidth: 1120, alignSelf: "center", padding: 16, gap: 16 }}>
        <XStack justify="space-between" items="center" flexWrap="wrap" gap={8}>
          <YStack flex={1} minW={140}>
            <Text role="heading" aria-level={1} fontSize={26} fontWeight="800" color="color">{variant === "home" ? "بثواني" : "تصفّح السوق"}</Text>
            <Button variant="quiet" minH={44} h="auto" self="flex-start" px={0}
              color="interactive-text" aria-label={`تغيير مدينة التسوّق، ${serviceCityLabel(cityId)}`}
              aria-expanded={showCityPicker} onPress={openCity}>{`${serviceCityLabel(cityId)} ▾`}</Button>
          </YStack>
          <YStack items="flex-end">
            <Link href="/notifications" asChild><Pressable accessibilityRole="link"><YStack minH={44} justify="center">
              <Text fontWeight="600" color="interactive-text">الإشعارات</Text>
            </YStack></Pressable></Link>
            <Button testID="stores-refresh" variant="quiet" minH={44} color="interactive-text"
              aria-label="تحديث المتاجر والتصنيفات" onPress={refresh}>تحديث</Button>
          </YStack>
        </XStack>
        <Card p={14} gap={12} rounded={16} borderWidth={1} borderColor="border-color" backgroundColor="surface">
          {showCityPicker ? <>
            <Text role="heading" aria-level={2} fontSize={18} fontWeight="700" color="color">اختر مدينة التسوّق</Text>
            <ServiceCityScope key={api} origin={api} currentCity={cityId} onApply={closeCityPicker} />
            <Button variant="quiet" minH={44} color="interactive-text" onPress={() => closeCityPicker()}>العودة للبحث</Button>
          </> : <>
            <Text role="heading" aria-level={2} fontSize={20} fontWeight="700" color="color">ماذا تبحث عنه اليوم؟</Text>
            <RadioGroup orientation="horizontal" aria-label="نوع نتائج البحث" value={mode} w="100%"
              onValueChange={value => {
                if (value === "stores" || value === "offers") router.setParams({ mode: value === "offers" ? value : undefined });
              }}>
              <XStack w="100%" gap={8} flexWrap="wrap">
              {(["stores", "offers"] as const).map(value => {
                const label = value === "stores" ? "متاجر" : "منتجات";
                return <RadioGroup.Item key={value} value={value} aria-label={label} flex={1} minW={112} minH={44} px={12} rounded={10}
                  borderWidth={1} borderColor={mode === value ? "interactive-text" : "border-color"}
                  backgroundColor={mode === value ? "action-soft" : "surface"}>
                  <XStack items="center" gap={6}>
                    <RadioGroup.Indicator w={10} h={10} rounded={5} backgroundColor="interactive-text" />
                    <NativeText style={{ color: mode === value ? theme.interactiveText : theme.color, fontWeight: "600", textAlign: "center", flexShrink: 1 }}>{label}</NativeText>
                  </XStack>
                </RadioGroup.Item>;
              })}
              </XStack>
            </RadioGroup>
            <YStack gap={8}>
              <Input testID="stores-search" aria-label={mode === "offers" ? "البحث باسم المنتج" : "البحث باسم المتجر"}
                placeholder={mode === "offers" ? "ابحث باسم المنتج" : "ابحث باسم المتجر"} placeholderTextColor="text-secondary"
                value={draftQuery} onChangeText={value => setDraft({ query, value: capturePublicSearchDraft(value) })} returnKeyType="search"
                onSubmitEditing={submitSearch} minH={48} color="color" borderColor="border-color" backgroundColor="background" />
              <XStack gap={8} flexWrap="wrap">
                <Button flex={1} minH={44} disabled={admittedDraft === null} backgroundColor="accent-background" color="accent-color"
                  fontWeight="700" aria-disabled={admittedDraft === null} onPress={submitSearch}>عرض النتائج</Button>
                {query ? <Button variant="quiet" minH={44} color="interactive-text" onPress={() => { setDraft({ query, value: "" }); router.setParams({ q: undefined }); }}>مسح البحث</Button> : null}
              </XStack>
              {admittedDraft === null ? <Text testID="stores-search-error" role="alert" color="danger-text">{INVALID_PUBLIC_SEARCH_MESSAGE}</Text> : null}
            </YStack>
          </>}
        </Card>
        <YStack gap={8}>
          <Text role="heading" aria-level={2} fontSize={18} fontWeight="700" color="color">تصفّح حسب النشاط</Text>
          {visibleVerticals.loading ? <ActivityIndicator aria-label="جاري تحميل أنواع المتاجر" color={theme.actionBackground} /> : null}
          <RadioGroup orientation="horizontal" aria-label="نوع النشاط" value={vertical} w="100%"
            onValueChange={value => {
              if (!value || visibleVerticals.items.some(item => item.id === value)) router.setParams({ vertical: value || undefined });
            }}>
            <XStack w="100%" gap={8} flexWrap="wrap">
            <RadioGroup.Item value="" testID="vertical-filter-clear" aria-label="كل أنواع المتاجر" minW={88} minH={44} px={12} rounded={10}
              borderWidth={1} borderColor={!vertical ? "interactive-text" : "border-color"} backgroundColor={!vertical ? "action-soft" : "surface"}>
              <XStack items="center" gap={6}>
                <RadioGroup.Indicator w={10} h={10} rounded={5} backgroundColor="interactive-text" />
                <NativeText style={{ color: !vertical ? theme.interactiveText : theme.color, fontWeight: "600", textAlign: "center", flexShrink: 1 }}>الكل</NativeText>
              </XStack>
            </RadioGroup.Item>
            {visibleVerticals.items.map(item => {
              const label = `${publicVerticalLabel(item.id)} (${item.storeCount})`;
              return <RadioGroup.Item key={item.id} value={item.id} testID={`vertical-option-${item.id}`} aria-label={label}
                minW={88} minH={44} px={12} rounded={10} borderWidth={1} borderColor={vertical === item.id ? "interactive-text" : "border-color"}
                backgroundColor={vertical === item.id ? "action-soft" : "surface"}>
                <XStack items="center" gap={6}>
                  <RadioGroup.Indicator w={10} h={10} rounded={5} backgroundColor="interactive-text" />
                  <NativeText style={{ color: vertical === item.id ? theme.interactiveText : theme.color, fontWeight: "600", textAlign: "center", flexShrink: 1 }}>{label}</NativeText>
                </XStack>
              </RadioGroup.Item>;
            })}
            </XStack>
          </RadioGroup>
          {visibleVerticals.cursor && !visibleVerticals.error ? <Button testID="vertical-options-more" variant="quiet" minH={44}
            disabled={visibleVerticals.loadingMore} onPress={loadMoreVerticals}>{visibleVerticals.loadingMore ? "جاري التحميل" : "أنواع أخرى"}</Button> : null}
          {visibleVerticals.error ? <Button testID="vertical-options-retry" variant="outlined" minH={44} color="interactive-text"
            onPress={() => setVerticalRetry(value => value + 1)}>تعذّر تحميل الأنواع — إعادة المحاولة</Button> : null}
          {!visibleVerticals.loading && !visibleVerticals.error && !visibleVerticals.items.length ? <Text color="text-secondary">لا توجد أنواع متاجر متاحة لهذه المدينة حاليًا.</Text> : null}
        </YStack>
        <XStack justify="space-between" items="center" flexWrap="wrap" gap={8}>
          <Text role="heading" aria-level={2} fontSize={20} fontWeight="700" color="color">{resultTitle}</Text>
          <Link href={variant === "home" ? { pathname: "/stores", params: browseParams } : { pathname: "/", params: browseParams }} asChild>
            <Pressable accessibilityRole="link" style={{ minHeight: 44, minWidth: 112, justifyContent: "center", flexShrink: 0, paddingHorizontal: 8 }}>
              <NativeText style={{ color: theme.interactiveText, fontWeight: "700", textAlign: "center", alignSelf: "stretch" }}>
                {variant === "home" ? (mode === "offers" ? "جميع المنتجات" : "جميع المتاجر") : "الرئيسية"}
              </NativeText>
            </Pressable>
          </Link>
        </XStack>
        {visible.loading ? <ActivityIndicator aria-label={`جارٍ تحميل ${resultTitle}`} color={theme.actionBackground} /> : null}
        {!visible.loading && !visible.items.length && !visible.error ? <Card p={18} gap={12} rounded={14} borderWidth={1} borderColor="border-color" backgroundColor="surface">
          <Text fontSize={18} fontWeight="700" color="color">لا توجد نتائج حاليًا</Text>
          <Text testID="stores-empty" aria-live="polite" color="text-secondary">
            {mode === "offers" ? "لا توجد منتجات متاحة مطابقة لاختيارك." : query || vertical ? "لا توجد متاجر مطابقة لاختيارك." : "لا توجد متاجر منشورة لهذه المدينة حاليًا."}
          </Text>
          {query || vertical ? <Button testID="stores-clear-empty-filters" variant="outlined" minH={44} onPress={clearFilters}>مسح البحث والتصنيف</Button>
            : <Button variant="outlined" minH={44} onPress={openCity}>اختيار مدينة أخرى</Button>}
        </Card> : null}
        {visible.items.map(store => {
          if ("offer" in store) {
            const { offer, storeName } = store;
            return <Link key={offer.id} href={{ pathname: "/store/[id]", params: { ...browseParams, id: offer.storeId, offer: offer.id } }} asChild>
              <Pressable testID={`marketplace-offer-${offer.id}`} accessibilityRole="link">
                <Card p={14} gap={8} rounded={14} borderWidth={1} borderColor="border-color" backgroundColor="surface">
                  <Text fontSize={18} fontWeight="700" color="color">{offer.name}</Text>
                  <Text color="text-secondary">{storeName}</Text>
                  <Text fontWeight="700" color="color">{`${formatExactYer(String(offer.priceYer))} ريال يمني — سعر عرض`}</Text>
                </Card>
              </Pressable>
            </Link>;
          }
          const availability = describeStoreOrderability(store);
          return <Link key={store.id} href={{ pathname: "/store/[id]", params: { ...browseParams, id: store.id } }} asChild>
            <Pressable testID={`store-${store.id}`} accessibilityRole="link" aria-label={`عرض المتجر ${store.name}`}>
              <Card p={14} gap={8} rounded={14} borderWidth={1} borderColor="border-color" backgroundColor="surface">
                <Text fontSize={19} fontWeight="700" color="color">{store.name}</Text>
                <Text color="text-secondary">{publicVerticalLabel(store.verticalId)}</Text>
                <Text testID={`availability-status-${store.id}`} color="warning-text">{availability.headline}</Text>
                {store.orderabilityStatus === "OPEN_FOR_ORDERS" ? <Text color="text-secondary">{availability.detail}</Text> : null}
                <Text color="interactive-text" fontWeight="700">تصفّح المتجر</Text>
              </Card>
            </Pressable>
          </Link>;
        })}
        {visible.error ? <Card p={16} gap={8} backgroundColor="surface" rounded={12}>
          <Text testID="stores-error" role="alert" color="danger-text">{message(visible.error)}</Text>
          {visible.error !== "DSH_ENDPOINT_NOT_CONFIGURED" ? <Button variant="outlined" minH={44} onPress={() => setRetry(value => value + 1)}>إعادة المحاولة</Button> : null}
        </Card> : null}
        {visible.cursor && !visible.error ? <Button variant="outlined" minH={44} disabled={visible.loadingMore} onPress={loadMore}>{visible.loadingMore ? "جارٍ التحميل" : "عرض المزيد"}</Button> : null}
      </ScrollView>
    </SafeAreaView>
  );
}
