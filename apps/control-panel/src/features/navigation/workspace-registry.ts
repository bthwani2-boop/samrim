import type { IdentityOperatorPermission } from "@bthwani/identity";

export type WorkspaceGroup = "home" | "operations" | "stores" | "catalog" | "marketing" | "finance" | "administration" | "policies";
export type WorkspaceEntry = Readonly<{
  href: string;
  label: string;
  group: WorkspaceGroup;
  permission: IdentityOperatorPermission | null;
  owner: "Identity" | "DSH" | "WLT" | "multiple";
}>;

export const workspaceGroupLabels: Readonly<Record<WorkspaceGroup, string>> = {
  home: "الرئيسية",
  operations: "العمليات",
  stores: "المتاجر",
  catalog: "الكتالوج",
  marketing: "التسويق",
  finance: "المالية",
  administration: "الإدارة والموظفون",
  policies: "السياسات",
};

// Null requires a separate verified access rule; it NEVER means a public route.
// Navigation metadata is not service authorization.
export const workspaceRegistry: readonly WorkspaceEntry[] = [
  { href: "/workspace", label: "الرئيسية", group: "home", permission: null, owner: "multiple" },
  { href: "/operations", label: "العمليات والطلبات", group: "operations", permission: "operations", owner: "DSH" },
  { href: "/captains", label: "الكباتن", group: "operations", permission: "operations", owner: "DSH" },
  { href: "/merchants", label: "التجار والمتاجر", group: "stores", permission: "merchant", owner: "DSH" },
  { href: "/catalog", label: "الكتالوج", group: "catalog", permission: "catalog", owner: "DSH" },
  { href: "/marketing", label: "التسويق", group: "marketing", permission: "marketing", owner: "DSH" },
  { href: "/finance", label: "المالية", group: "finance", permission: "finance", owner: "WLT" },
  { href: "/hr", label: "الموظفون", group: "administration", permission: "hr", owner: "DSH" },
  { href: "/access", label: "الوصول والصلاحيات", group: "administration", permission: null, owner: "Identity" },
  { href: "/policies", label: "السياسات", group: "policies", permission: "platform_policies", owner: "multiple" },
] as const;

export type WorkspaceSubsection = Readonly<{ parent: string; href: string; label: string }>;

// Existing pages only. Every subsection inherits the parent route's Identity gate;
// this is navigation metadata and never grants authorization by itself.
export const workspaceSubsections: readonly WorkspaceSubsection[] = [
  { parent: "/merchants", href: "/merchants/joining", label: "مراجعة المتاجر غير المنشورة" },
  { parent: "/merchants", href: "/merchants/public-stores", label: "متاجر السوق" },
  { parent: "/catalog", href: "/catalog/shared-products", label: "المنتجات المشتركة" },
  { parent: "/catalog", href: "/catalog/products", label: "عروض المتاجر" },
  { parent: "/catalog", href: "/catalog/categories", label: "الفئات" },
  { parent: "/finance", href: "/finance/merchant-store-commissions", label: "عمولات المتاجر" },
  { parent: "/hr", href: "/hr/employees", label: "الموظفون" },
  { parent: "/policies", href: "/policies/store-registration", label: "قبول المتاجر الجديدة" },
];

export function findWorkspaceEntry(pathname: string): WorkspaceEntry | null {
  let normalized = (pathname.split("?")[0] ?? "").split("#")[0] ?? "/";
  while (normalized.length > 1 && normalized.endsWith("/")) normalized = normalized.slice(0, -1);
  if (!normalized) normalized = "/";
  return [...workspaceRegistry]
    .sort((a, b) => b.href.length - a.href.length)
    .find((item) => normalized === item.href || normalized.startsWith(`${item.href}/`)) ?? null;
}
