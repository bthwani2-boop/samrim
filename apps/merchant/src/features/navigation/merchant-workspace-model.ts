import type { MerchantCatalogStatus, MerchantOwnedStore } from "@bthwani/dsh";

export const merchantNavigation = [
  { id: "home", label: "الرئيسية", description: "ملخص المتاجر المرتبطة بحسابك" },
  { id: "stores", label: "المتاجر", description: "ابحث عن متجرك وراجع حالة نشره" },
  { id: "orders", label: "الطلبات", description: "إدارة الطلبات غير متاحة حاليًا" },
  { id: "products", label: "المنتجات", description: "الكتالوج الخاص بمتاجرك من DSH؛ الإدارة والتعديل قيد التطوير" },
  { id: "inventory", label: "المخزون", description: "ملخص المخزون وأسعار وكميات المسودات لدى DSH" },
  { id: "staff", label: "الموظفون", description: "إدارة سجل موظفي متجرك وفق صلاحياتك الحالية" },
  { id: "insights", label: "التقارير", description: "تقارير المخزون والكتالوج حسب المتجر من DSH" },
  { id: "wallet", label: "المحفظة", description: "مقترحات الاتفاقيات المالية حسب المتجر" },
  { id: "account", label: "الحساب والإعدادات", description: "إعدادات حساب التاجر ومظهر التطبيق" },
  { id: "more", label: "المزيد", description: "اختصارات مساحة التاجر" },
] as const;

export type MerchantSection = (typeof merchantNavigation)[number]["id"];

export const merchantMobileSections: readonly MerchantSection[] = [
  "home", "orders", "products", "wallet", "more",
];

export function merchantStoreSummary(stores: readonly MerchantOwnedStore[]) {
  const published = stores.filter(store => store.published).length;
  return { total: stores.length, published, unpublished: stores.length - published };
}

export type MerchantPublicationFilter = "all" | "published" | "unpublished";
export type MerchantRelationFilter = "all" | MerchantOwnedStore["relation"];
export type MerchantDirectoryFilters = Readonly<{
  query: string;
  publication: MerchantPublicationFilter;
  relation: MerchantRelationFilter;
}>;
export const defaultMerchantDirectoryFilters: MerchantDirectoryFilters = {
  query: "", publication: "all", relation: "all",
};

export function filterMerchantStores(
  stores: readonly MerchantOwnedStore[],
  query: string,
  publication: MerchantPublicationFilter,
  relation: MerchantRelationFilter = "all",
) {
  const term = query.trim().normalize("NFKC").toLowerCase();
  return stores.filter(store =>
    (publication === "all" || store.published === (publication === "published")) &&
    (relation === "all" || store.relation === relation) &&
    (store.name.normalize("NFKC").toLowerCase().includes(term) || store.id.includes(term)),
  );
}

type StoreTarget = Readonly<{ actorId: string; storeId: string }>;
type StoreDirectoryLocation = Readonly<{
  section: "stores";
  target?: StoreTarget;
}> & Partial<MerchantDirectoryFilters>;
type ReportLocation = Readonly<{
  section: "insights";
  target?: StoreTarget;
  returnTo?: StoreDirectoryLocation;
}>;
type CatalogLocation = Readonly<{
  section: "products" | "inventory";
  target?: StoreTarget;
  status?: MerchantCatalogStatus | undefined;
  returnTo?: StoreDirectoryLocation | ReportLocation;
}>;
export type MerchantWorkspaceLocation =
  | StoreDirectoryLocation
  | ReportLocation
  | CatalogLocation
  | Readonly<{ section: "staff"; target?: StoreTarget }>
  | Readonly<{ section: Exclude<MerchantSection, "stores" | "insights" | "products" | "inventory" | "staff"> }>;

type WorkspaceAction =
  | Readonly<{ type: "section"; section: MerchantSection }>
  | Readonly<{ type: "stores"; publication: MerchantPublicationFilter }>
  | Readonly<{ type: "directory-filter"; filters: Partial<MerchantDirectoryFilters> }>
  | Readonly<{ type: "directory-list" }>
  | Readonly<{ type: "store"; section: "stores" | "products" | "inventory" | "insights" | "staff"; storeId: string }>
  | Readonly<{ type: "report-catalog"; storeId: string; status: MerchantCatalogStatus | undefined }>
  | Readonly<{ type: "back" }>;

export function workspaceStoreId(
  target: StoreTarget | undefined,
  actorId: string,
  stores: readonly MerchantOwnedStore[],
): string | undefined {
  return actorId && target?.actorId === actorId && stores.some(store => store.id === target.storeId)
    ? target.storeId : undefined;
}

function directoryList(location: StoreDirectoryLocation): StoreDirectoryLocation {
  const { target: _target, ...list } = location;
  return list;
}

export function navigateMerchantWorkspace(
  current: MerchantWorkspaceLocation,
  actorId: string,
  stores: readonly MerchantOwnedStore[],
  action: WorkspaceAction,
): MerchantWorkspaceLocation {
  switch (action.type) {
    case "section":
      return current.section === action.section ? current : { section: action.section };
    case "stores":
      return { section: "stores", publication: action.publication };
    case "directory-filter":
      return current.section === "stores" && !workspaceStoreId(current.target, actorId, stores)
        ? { ...directoryList(current), ...action.filters } : current;
    case "directory-list":
      return current.section === "stores" ? directoryList(current) : current;
    case "back": {
      if (!("returnTo" in current) || !current.returnTo) return current;
      const destination = current.returnTo;
      if (!destination.target) return destination;
      if (!workspaceStoreId(destination.target, actorId, stores)) {
        return destination.section === "stores" && destination.target.actorId === actorId
          ? directoryList(destination) : { section: destination.section };
      }
      if (destination.section === "insights" && destination.returnTo &&
          !workspaceStoreId(destination.returnTo.target, actorId, stores)) {
        return { section: "insights", target: destination.target };
      }
      return destination;
    }
    case "report-catalog": {
      if (current.section !== "insights") return current;
      const target = { actorId, storeId: action.storeId };
      if (!workspaceStoreId(target, actorId, stores)) return current;
      return { section: "inventory", target, status: action.status, returnTo: { ...current, target } };
    }
    case "store": {
      const target = { actorId, storeId: action.storeId };
      if (!workspaceStoreId(target, actorId, stores)) return current;
      const details: StoreDirectoryLocation = {
        ...(current.section === "stores" ? directoryList(current) : { section: "stores", publication: "all" }),
        target,
      };
      switch (action.section) {
        case "stores":
          return details;
        case "staff":
          return { section: "staff", target };
        case "insights":
          return { section: "insights", target, returnTo: details };
        case "products":
        case "inventory":
          return { section: action.section, target, returnTo: details };
      }
    }
  }
}
