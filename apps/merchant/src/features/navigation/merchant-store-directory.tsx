import type { MerchantOwnedStore } from "@bthwani/dsh";
import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import { useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import type { MerchantWorkspaceAccess } from "../access/entry-access";
import CatalogVisitBoundary from "../catalog/catalog-visit-boundary";
import InventorySummary from "../catalog/inventory-summary";
import EmployeesScreen from "../employees/employees-screen";
import CommercialAgreement from "../finance/commercial-agreement";
import MerchantPublicLink from "../stores/merchant-public-link";
import StoreAvailability from "../stores/store-availability";
import StoreProfile from "../stores/store-profile";
import { defaultMerchantDirectoryFilters, filterMerchantStores, type MerchantDirectoryFilters } from "./merchant-workspace-model";

const publicationOptions = [
  { id: "all", label: "الكل" },
  { id: "published", label: "منشورة" },
  { id: "unpublished", label: "غير منشورة" },
] as const;

const relationOptions = [
  { id: "all", label: "كل الأنواع" },
  { id: "MARKETPLACE", label: "سوق بثواني" },
  { id: "DIRECT", label: "مباشر" },
] as const;

function publicationLabel(store: MerchantOwnedStore) {
  return store.published ? "منشور" : "غير منشور";
}

function relationLabel(store: MerchantOwnedStore) {
  return store.relation === "MARKETPLACE" ? "ضمن سوق بثواني" : "متجر مباشر";
}

export default function MerchantStoreDirectory({
  access, actorId, stores, filters, selectedStoreId, onFilterChange, onOpenStore, onCloseStore, onOpenCatalog, onOpenReport, onRefresh,
}: Readonly<{
  access: MerchantWorkspaceAccess;
  actorId: string;
  stores: readonly MerchantOwnedStore[];
  filters: MerchantDirectoryFilters;
  selectedStoreId: string | undefined;
  onFilterChange: (filters: Partial<MerchantDirectoryFilters>) => void;
  onOpenStore: (storeId: string) => void;
  onCloseStore: () => void;
  onOpenCatalog: (storeId: string, priceStockOnly?: boolean) => void;
  onOpenReport: (storeId: string) => void;
  onRefresh?: (() => void) | undefined;
}>) {
  const { theme } = useMobileAppearance();
  const { query, publication, relation } = filters;
  const selected = stores.find(store => store.id === selectedStoreId);
  const [teamScope,setTeamScope]=useState<string|null>(null);
  const currentTeamScope=JSON.stringify([actorId,selected?.id]);
  const [preparationScope, setPreparationScope] = useState<string | null>(null);
  const preparationOpen = Boolean(actorId && selected && preparationScope === currentTeamScope);

  const button = {
    minHeight: 44, paddingHorizontal: 12, paddingVertical: 8, justifyContent: "center" as const,
    borderRadius: 10, borderWidth: 1, borderColor: theme.borderColor,
  };
  const card = {
    borderColor: theme.borderColor, borderWidth: 1, borderRadius: 14,
    backgroundColor: theme.surface, gap: 10, padding: 16,
  };
  const text = { color: theme.color };
  const secondary = { color: theme.colorSecondary };

  if (selected) {
    return (
      <View testID="merchant-store-details" style={{ gap: 12 }}>
        <Pressable accessibilityRole="button" onPress={onCloseStore}
          style={{ ...button, alignSelf: "flex-start" }}>
          <Text style={{ color: theme.interactiveText }}>العودة إلى المتاجر</Text>
        </Pressable>
        <View style={card}>
          <Text accessibilityRole="header" style={{ ...text, fontSize: 22, fontWeight: "700" }}>
            {selected.name}
          </Text>
          <Text style={text}>{publicationLabel(selected)}</Text>
          <Text style={secondary}>{relationLabel(selected)}</Text>
          <Text selectable accessibilityLabel={`معرّف المتجر ${selected.id}`} style={secondary}>{selected.id}</Text>
          <Pressable accessibilityRole="button" style={{ ...button, alignSelf: "flex-start" }}
            onPress={() => onOpenCatalog(selected.id)}>
            <Text style={{ color: theme.interactiveText }}>إدارة منتجات هذا المتجر</Text>
          </Pressable>
        </View>
        <View style={card}>
          <Text accessibilityRole="header" style={{ ...text, fontSize: 19, fontWeight: "700" }}>تجهيز المتجر</Text>
          <Text style={secondary}>بيانات المخزون لدى DSH ومقترح الاتفاقية لدى WLT. لا تُعد هذه البيانات موافقة على النشر أو اتفاقية نافذة.</Text>
          <Pressable accessibilityRole="button" style={button} onPress={() => onOpenCatalog(selected.id, true)}>
            <Text style={{ color: theme.interactiveText }}>إدارة مخزون هذا المتجر</Text>
          </Pressable>
          <Pressable accessibilityRole="button" accessibilityLabel="فتح تقرير مخزون هذا المتجر"
            style={button} onPress={() => onOpenReport(selected.id)}>
            <Text style={{ color: theme.interactiveText }}>فتح تقرير المخزون</Text>
          </Pressable>
          <Pressable accessibilityRole="button" accessibilityLabel="عرض بيانات تجهيز المتجر"
            accessibilityState={{ expanded: preparationOpen }} style={button}
            onPress={() => setPreparationScope(current => current === currentTeamScope ? null : currentTeamScope)}>
            <Text style={{ color: theme.interactiveText }}>{preparationOpen ? "إغلاق بيانات تجهيز المتجر" : "عرض بيانات تجهيز المتجر"}</Text>
          </Pressable>
          {preparationOpen ? <>
            <CatalogVisitBoundary access={access} actorId={actorId} storeId={selected.id}>
              {visit => <InventorySummary visit={visit} actorId={actorId} storeId={selected.id} />}
            </CatalogVisitBoundary>
            <CommercialAgreement access={access} key={JSON.stringify([actorId, selected.id, "agreement"])} actorId={actorId} storeId={selected.id} />
          </> : null}
        </View>
        <MerchantPublicLink access={access} key={`${actorId}:${selected.id}:public`} actorId={actorId}
          storeId={selected.id} published={selected.published} />
        <StoreProfile key={currentTeamScope} access={access} storeId={selected.id} actorId={actorId} onUpdated={onRefresh} />
        <StoreAvailability key={currentTeamScope} access={access} storeId={selected.id} actorId={actorId} />
        <Pressable accessibilityRole="button" accessibilityLabel="إدارة موظفي التاجر" style={button}
          onPress={()=>setTeamScope(current=>current===currentTeamScope?null:currentTeamScope)}>
          <Text style={{color:theme.interactiveText}}>{teamScope===currentTeamScope?"إغلاق سجل الموظفين":"إدارة موظفي التاجر"}</Text>
        </Pressable>
        {teamScope===currentTeamScope?<EmployeesScreen access={access} actorId={actorId} storeId={selected.id}/>:null}
      </View>
    );
  }

  if (stores.length === 0) {
    return <View style={card}><Text style={text}>لا توجد متاجر مرتبطة بحسابك حاليًا.</Text></View>;
  }

  const visible = filterMerchantStores(stores, query, publication, relation);
  const hasFilter = query.trim() !== "" || publication !== "all" || relation !== "all";
  return (
    <View testID="merchant-store-directory" style={{ gap: 12 }}>
      <TextInput value={query} onChangeText={query => onFilterChange({ query })} maxLength={120}
        accessibilityLabel="البحث في متاجري" placeholder="ابحث باسم المتجر أو معرّفه"
        placeholderTextColor={theme.colorSecondary} returnKeyType="search"
        style={{ ...button, ...text, backgroundColor: theme.surface, fontSize: 16 }}
      />
      <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
        {publicationOptions.map(option => (
          <Pressable key={option.id} accessibilityRole="button"
            accessibilityState={{ selected: publication === option.id }}
            onPress={() => onFilterChange({ publication: option.id })}
            style={{ ...button, backgroundColor: publication === option.id ? theme.actionSoft : theme.surface }}
          >
            <Text style={{ color: publication === option.id ? theme.interactiveText : theme.color }}>{option.label}</Text>
          </Pressable>
        ))}
      </View>
      <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
        {relationOptions.map(option => (
          <Pressable key={option.id} accessibilityRole="button"
            accessibilityState={{ selected: relation === option.id }}
            onPress={() => onFilterChange({ relation: option.id })}
            style={{ ...button, backgroundColor: relation === option.id ? theme.actionSoft : theme.surface }}>
            <Text style={{ color: relation === option.id ? theme.interactiveText : theme.color }}>{option.label}</Text>
          </Pressable>
        ))}
        {hasFilter ? (
          <Pressable accessibilityRole="button" style={button}
            onPress={() => onFilterChange(defaultMerchantDirectoryFilters)}>
            <Text style={{ color: theme.interactiveText }}>مسح التصفية</Text>
          </Pressable>
        ) : null}
      </View>
      <Text accessibilityLiveRegion="polite" style={secondary}>عدد المتاجر المعروضة: {visible.length}</Text>
      {visible.length === 0 ? (
        <View style={card}>
          <Text accessibilityLiveRegion="polite" style={text}>لا توجد متاجر مطابقة.</Text>
        </View>
      ) : visible.map(store => (
        <Pressable key={store.id} accessibilityRole="button" accessibilityLabel={`عرض ${store.name}`}
          onPress={() => onOpenStore(store.id)} style={card}>
          <Text style={{ ...text, fontSize: 18, fontWeight: "700" }}>{store.name}</Text>
          <Text style={secondary}>{relationLabel(store)} · {publicationLabel(store)}</Text>
        </Pressable>
      ))}
    </View>
  );
}
