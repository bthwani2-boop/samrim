import { isPublicId, type MerchantCatalogStatus, type MerchantOwnedStore } from "@bthwani/dsh";
import type { MerchantDirectoryFilters } from "../stores/store-directory-model";

export const merchantNavigation = [
  { id: "home", label: "الرئيسية", description: "ملخص المتاجر المرتبطة بحسابك" },
  { id: "stores", label: "المتاجر", description: "ابحث عن متجرك وراجع حالة نشره" },
  { id: "orders", label: "الطلبات", description: "عرض الطلبات ومراحل التجهيز على التطبيق الأصلي" },
  { id: "products", label: "المنتجات", description: "الكتالوج الخاص بمتاجرك من DSH وإدارة المسودات والاستيراد والتصدير" },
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
