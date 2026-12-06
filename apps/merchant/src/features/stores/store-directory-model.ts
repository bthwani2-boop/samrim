import type { MerchantOwnedStore } from "@bthwani/dsh";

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
