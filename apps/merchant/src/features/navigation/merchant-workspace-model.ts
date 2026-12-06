import { isPublicId, type MerchantCatalogStatus, type MerchantOwnedStore } from "@bthwani/dsh";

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

export const merchantSectionPaths = {
  "home": "/home",
  "stores": "/store",
  "orders": "/orders",
  "products": "/products",
  "inventory": "/products/quick-prices",
  "staff": "/employees",
  "insights": "/insights",
  "wallet": "/wallet",
  "account": "/account",
  "more": "/more"
} as const satisfies Record<MerchantSection, string>;

// Route selectors are untrusted presentation inputs, never Store authority.
type RouteParameters = Readonly<Record<string, string | string[] | undefined>>;
const one = (value: string | string[] | undefined) => typeof value === "string" ? value : undefined;
export function merchantRouteSelection(params: RouteParameters, stores: readonly MerchantOwnedStore[]) {
  const raw = one(params.storeId);
  const storeId = raw && isPublicId(raw) && stores.some(store => store.id === raw) ? raw : undefined;
  const status = one(params.status);
  const catalogStatus: MerchantCatalogStatus | undefined = status === "published" || status === "unpublished" ||
    status === "available" || status === "unavailable" || status === "stockout" ? status : undefined;
  const publication = one(params.publication), relation = one(params.relation);
  const filters: MerchantDirectoryFilters = {
    query: one(params.query) ?? "",
    publication: publication === "published" || publication === "unpublished" ? publication : "all",
    relation: relation === "MARKETPLACE" || relation === "DIRECT" ? relation : "all",
  };
  return { storeId, invalidStore: params.storeId !== undefined && !storeId,
    invalidStatus: params.status !== undefined && !catalogStatus, status: catalogStatus, filters };
}
