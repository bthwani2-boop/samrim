import type { MerchantCatalogStatus, MerchantOwnedStore } from "@bthwani/dsh";
import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import { createRadioGroup } from "@bthwani/tamagui-config/radio-group";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import type { MerchantWorkspaceAccess } from "../access/entry-access";
import CatalogExport from "../catalog/catalog-export";
import CatalogVisitBoundary from "../catalog/catalog-visit-boundary";
import InventorySummary from "../catalog/inventory-summary";

type Selection = Readonly<{ actorId: string; storeId: string; revision: number }>;

export default function InsightsScreen({ access, actorId, stores, storeId, onSelectStore, onOpenCatalog }: Readonly<{
  access: MerchantWorkspaceAccess;
  actorId: string;
  stores: readonly MerchantOwnedStore[];
  storeId: string | undefined;
  onSelectStore: (storeId: string) => void;
  onOpenCatalog: (storeId: string, status: MerchantCatalogStatus | undefined) => void;
}>) {
  const { theme } = useMobileAppearance();
  const [revision, setRevision] = useState(0);
  const selected = stores.find(store => store.id === storeId);
  const selection = useMemo<Selection | null>(() => actorId && storeId ? { actorId, storeId, revision } : null, [actorId, storeId, revision]);
  const activeSelection = useRef<Selection | null>(null);
  useLayoutEffect(() => {
    activeSelection.current = selected ? selection : null;
    return () => { activeSelection.current = null; };
  }, [selected, selection]);
  const button = {
    minHeight: 44, justifyContent: "center" as const, borderWidth: 1,
    borderRadius: 10, borderColor: theme.borderColor, paddingHorizontal: 14, paddingVertical: 8,
  };

  const radio = createRadioGroup({ values: stores.map(store => store.id), selected: selected?.id ?? null,
    web: Platform.OS === "web", onSelect: next => { if (next !== storeId) onSelectStore(next); } });

  if (!actorId) return <Text accessibilityRole="alert" style={{ color: theme.warningText }}>
    افتح التقارير من مساحة التاجر الموثقة.
  </Text>;

  return <View testID="merchant-inventory-reports" style={{ gap: 14 }}>
    <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 20, fontWeight: "700" }}>
      تقارير المخزون والكتالوج
    </Text>
    <Text style={{ color: theme.colorSecondary }}>
      تُقرأ مؤشرات العروض والمخزون من DSH للمتجر المحدد. لا تتضمن هذه التقارير المبيعات أو الطلبات أو المستحقات المالية.
    </Text>
    {stores.length === 0 ? <Text accessibilityRole="alert" style={{ color: theme.warningText }}>
      لا توجد متاجر مرتبطة بحسابك حاليًا.
    </Text> : <>
      <Text style={{ color: theme.color, fontWeight: "600" }}>اختر المتجر للتقرير</Text>
      <View accessibilityRole="radiogroup" accessibilityLabel="المتجر المحدد للتقرير"
        style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {stores.map(store => {
          const option = radio(store.id);
          const checked = option["aria-checked"];
          return <Pressable key={store.id} {...option}
            accessibilityLabel={`تقارير ${store.name}`} style={{ ...button, backgroundColor: checked ? theme.actionSoft : theme.surface }}>
            <Text style={{ color: checked ? theme.interactiveText : theme.color }}>{radio.label(store.id, store.name)}</Text>
          </Pressable>;
        })}
      </View>
    </>}
    {selected && selection ? <CatalogVisitBoundary access={access} actorId={actorId} storeId={selected.id}>{visit => <View key={JSON.stringify([actorId, selected.id])} style={{ gap: 12 }}>
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        <Text accessibilityRole="header" style={{ color: theme.color, fontWeight: "700" }}>{selected.name}</Text>
        <Pressable accessibilityRole="button" accessibilityLabel="تحديث تقرير المخزون" style={button}
          onPress={() => { if (visit.current() && activeSelection.current === selection) setRevision(previous => previous + 1); }}>
          <Text style={{ color: theme.interactiveText }}>تحديث التقرير</Text>
        </Pressable>
      </View>
      <InventorySummary visit={visit} key={JSON.stringify([actorId, selected.id, selection.revision])}
        actorId={actorId} storeId={selected.id}
        onShowStatus={status => {
          if (visit.current() && activeSelection.current === selection) onOpenCatalog(selected.id, status);
        }} />
      <CatalogExport visit={visit} actorId={actorId} storeId={selected.id} />
    </View>}</CatalogVisitBoundary> : null}
  </View>;
}
