import { type MerchantSharedCatalogPage, type MerchantSharedCatalogVariant, type prepareMerchantSharedCatalogPage, validMerchantCatalogSearch } from "@bthwani/dsh";
import { useMobileAppearance } from "@bthwani/expo-experience/appearance";
import { useEffect, useState } from "react";
import { ActivityIndicator, Pressable, Text, TextInput, View } from "react-native";
import type { MerchantStoreViewLifetime } from "../access/store-view-lifetime";
import { readMerchantSharedCatalog } from "./catalog-transport";

type Selection = Readonly<{ query: string; cursor?: string; status?: ReturnType<typeof prepareMerchantSharedCatalogPage>["status"] }>;
type Read = Readonly<{ selection: Selection; visit: MerchantStoreViewLifetime; storeId: string; actorId: string; page?: MerchantSharedCatalogPage; failed?: true }>;

const offerFilters = [
  { status: undefined, label: "جميع المتغيرات" },
  { status: "not-offered", label: "دون عرض في هذا المتجر" },
  { status: "offered", label: "لها عرض في هذا المتجر" },
] as const;

export default function MerchantSharedCatalogPicker({ visit, actorId, storeId, selectedId, onSelect, disabled }: Readonly<{
  visit: MerchantStoreViewLifetime; actorId: string; storeId: string; selectedId?: string;
  onSelect: (variant: MerchantSharedCatalogVariant) => void; disabled: boolean;
}>) {
  const { theme } = useMobileAppearance();
  const [search, setSearch] = useState("");
  const [selection, setSelection] = useState<Selection>({ query: "" });
  const [result, setResult] = useState<Read | null>(null);
  useEffect(() => {
    const controller = visit.request();
    if (controller.signal.aborted || !visit.current()) return;
    const request = { selection, visit, storeId, actorId };
    void readMerchantSharedCatalog(storeId, actorId, controller.signal, {
      limit: 20, query: selection.query, ...(selection.cursor ? { cursor: selection.cursor } : {}),
      ...(selection.status ? { status: selection.status } : {}),
    }, visit.session).then(page => {
      if (visit.current() && !controller.signal.aborted) setResult({ ...request, page });
    }).catch(() => {
      if (visit.current() && !controller.signal.aborted) setResult({ ...request, failed: true });
    });
    return () => controller.abort();
  }, [selection, visit, storeId, actorId]);
  const current = result?.selection === selection && result.visit === visit && result.storeId === storeId &&
    result.actorId === actorId && visit.current() ? result : null;
  const page = current?.page;
  const button = { minHeight: 44, borderRadius: 10, borderWidth: 1, borderColor: theme.borderColor,
    paddingHorizontal: 12, paddingVertical: 8, justifyContent: "center" as const };
  const searchNow = () => {
    if (visit.current() && !disabled && validMerchantCatalogSearch(search)) {
      setSelection(previous => ({ query: search, status: previous.status }));
    }
  };
  return <View testID="merchant-shared-variant-picker" style={{ gap: 8 }}>
    <Text style={{ color: theme.colorSecondary }}>اختر متغيرًا مؤهلًا من الكتالوج المركزي. المتغير نفسه قد يكون معروضًا في متاجر أخرى.</Text>
    <TextInput accessibilityLabel="البحث في المنتجات المشتركة" value={search} onChangeText={setSearch}
      maxLength={80} editable={!disabled} placeholder="اسم المنتج المشترك" placeholderTextColor={theme.colorSecondary}
      style={{ ...button, color: theme.color }} />
    <Pressable accessibilityRole="button" disabled={disabled || !validMerchantCatalogSearch(search)}
      accessibilityLabel="بحث في المنتجات المشتركة" onPress={searchNow} style={button}>
      <Text style={{ color: theme.interactiveText }}>بحث في المنتجات المشتركة</Text>
    </Pressable>
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
      {offerFilters.map(({ status, label }) => <Pressable key={status ?? "all"} accessibilityRole="button"
        accessibilityState={{ selected: selection.status === status, disabled }} disabled={disabled}
        onPress={() => { if (visit.current()) setSelection(previous => ({ query: previous.query, status })); }}
        style={{ ...button, backgroundColor: selection.status === status ? theme.actionSoft : theme.surface }}>
        <Text style={{ color: theme.interactiveText }}>{label}</Text>
      </Pressable>)}
    </View>
    {!current ? <ActivityIndicator accessibilityLabel="جارٍ قراءة المنتجات المشتركة" /> : null}
    {current?.failed ? <Text accessibilityRole="alert" style={{ color: theme.warningText }}>تعذّر التحقق من المتغيرات المشتركة لدى DSH.</Text> : null}
    {page?.items.length === 0 ? <Text style={{ color: theme.colorSecondary }}>لا توجد متغيرات مشتركة مطابقة.</Text> : null}
    {page?.items.map(variant => <Pressable key={variant.variantId} accessibilityRole="button"
      accessibilityLabel={`اختيار ${variant.name} — ${variant.variantId}`}
      accessibilityState={{ selected: selectedId === variant.variantId, disabled: disabled || variant.offerId !== null }}
      disabled={disabled || variant.offerId !== null}
      onPress={() => { if (visit.current() && current?.page === page && !disabled && variant.offerId === null) onSelect(variant); }}
      style={{ ...button, backgroundColor: selectedId === variant.variantId ? theme.actionSoft : theme.surface }}>
      <Text style={{ color: theme.color }}>{variant.name}</Text>
      <Text style={{ color: theme.colorSecondary }}>{variant.variantId}</Text>
      {variant.offerId ? <Text style={{ color: theme.colorSecondary }}>له عرض في هذا المتجر: {variant.offerId}</Text> : null}
    </Pressable>)}
    {page?.nextCursor ? <Pressable accessibilityRole="button" disabled={disabled} style={button}
      onPress={() => {
        const cursor = page.nextCursor;
        if (visit.current() && !disabled && cursor) setSelection(previous => previous === selection ? { ...previous, cursor } : previous);
      }}>
      <Text style={{ color: theme.interactiveText }}>الصفحة التالية</Text>
    </Pressable> : null}
    {selection.cursor || current?.failed ? <Pressable accessibilityRole="button" disabled={disabled} style={button}
      onPress={() => { if (visit.current() && !disabled) setSelection(previous => ({ query: previous.query, status: previous.status })); }}>
      <Text style={{ color: theme.interactiveText }}>إعادة البحث من البداية</Text>
    </Pressable> : null}
  </View>;
}
