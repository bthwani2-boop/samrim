/** Catalog offer, category and marketplace URL state; no competing Store directory. */
import { isPublicId } from "@bthwani/dsh";
import { captureJsonRecord } from "@bthwani/http-json";
import { type PublicSearchPage, parsePublicSearchPage, publicSearchParams } from "../navigation/public-search-query.ts";
import { parsePublicStoreBrowse, publicStoreDirectoryParams, type StoreBrowse } from "../stores/public-store-query.ts";

type OfferBrowse = PublicSearchPage & Readonly<{ storeId: string }>;

export function parsePublishedOfferQuery(input: unknown): OfferBrowse | null {
  const params = captureJsonRecord(input, [], ["store", "q", "cursor"]);
  if (!params) return null;
  const { store, q, cursor } = params;
  if (store === undefined && q === undefined && cursor === undefined) return { storeId: "", query: "" };
  const scope = parsePublicSearchPage(q, cursor);
  return isPublicId(store) && scope ? { storeId: store, ...scope } : null;
}

export function parsePublicVerticalQuery(input: unknown): StoreBrowse | null {
  const params = captureJsonRecord(input, [], ["city", "cursor"]);
  return params ? parsePublicStoreBrowse(params) : null;
}

export function parseCatalogTaxonomyQuery(input: unknown): { vertical: string; after?: string; verticalAfter?: string } | null {
  const params = captureJsonRecord(input, [], ["vertical", "after", "verticalAfter"]);
  if (!params) return null;
  const { vertical, after, verticalAfter } = params;
  if (verticalAfter !== undefined) {
    return vertical === undefined && after === undefined && isPublicId(verticalAfter) ? { vertical: "", verticalAfter } : null;
  }
  if (vertical === undefined && after === undefined) return { vertical: "" };
  if (!isPublicId(vertical) || (after !== undefined && !isPublicId(after))) return null;
  return { vertical, ...(after === undefined ? {} : { after }) };
}

type CatalogQuery =
  | { kind: "stores"; scope: StoreBrowse | null }
  | { kind: "offers"; scope: OfferBrowse | null }
  | { kind: "marketplace"; scope: StoreBrowse | null };

export function parsePublicCatalogQuery(input: unknown, pathname: "/catalog" | "/catalog/products"): CatalogQuery {
  // Capture the original representation once, then discriminate on its detached fields.
  const params = captureJsonRecord(input, [], ["mode", "city", "vertical", "q", "cursor", "store", "storeQ", "storeCursor"]);
  if (!params) return { kind: "offers", scope: null };
  const marketplace = captureJsonRecord(params, [], ["mode", "city", "vertical", "q", "cursor"]);
  if (marketplace?.mode === "marketplace") {
    const { mode: _mode, ...scope } = marketplace;
    return { kind: "marketplace", scope: parsePublicStoreBrowse(scope) };
  }
  const picker = pathname === "/catalog/products" ? captureJsonRecord(params, [], ["city", "storeQ", "storeCursor"]) : undefined;
  if (picker) {
    return { kind: "stores", scope: parsePublicStoreBrowse({ city: picker.city, q: picker.storeQ, cursor: picker.storeCursor }) };
  }
  return { kind: "offers", scope: parsePublishedOfferQuery(params) };
}

export function publishedOfferHref(scope: OfferBrowse, pathname: "/catalog" | "/catalog/products" = "/catalog"): string {
  const params = publicSearchParams(scope, "store", scope.storeId);
  if (scope.cursor) params.set("cursor", scope.cursor);
  return pathname + "?" + params.toString();
}


export function marketplaceOfferHref(scope: StoreBrowse, pathname: "/catalog" | "/catalog/products"): string {
  const params = publicStoreDirectoryParams(scope);
  params.set("mode", "marketplace");
  return pathname + "?" + params.toString();
}
