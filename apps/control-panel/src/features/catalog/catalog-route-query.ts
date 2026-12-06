/** Catalog offer, category and marketplace URL state; no competing Store directory. */
import { isPublicId } from "@bthwani/dsh";
import { admitsRouteQuery, type PublicSearchPage, parsePublicSearchPage, publicSearchParams, type RouteQuery } from "../route-admission/query.ts";
import { parsePublicStoreBrowse, publicStoreDirectoryParams, type StoreBrowse } from "../stores/public-store-query.ts";

type OfferBrowse = PublicSearchPage & Readonly<{ storeId: string }>;

export function parsePublishedOfferQuery(params: RouteQuery): OfferBrowse | null {
  if (!admitsRouteQuery(params, ["store", "q", "cursor"])) return null;
  const { store, q, cursor } = params;
  if (store === undefined && q === undefined && cursor === undefined) return { storeId: "", query: "" };
  const scope = parsePublicSearchPage(q, cursor);
  return isPublicId(store) && scope ? { storeId: store, ...scope } : null;
}

export function parsePublicVerticalQuery(params: RouteQuery): StoreBrowse | null {
  return admitsRouteQuery(params, ["city", "cursor"]) ? parsePublicStoreBrowse(params) : null;
}

export function parseCatalogTaxonomyQuery(params: RouteQuery): { vertical: string; after?: string; verticalAfter?: string } | null {
  if (!admitsRouteQuery(params, ["vertical", "after", "verticalAfter"])) return null;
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

export function parsePublicCatalogQuery(params: RouteQuery, pathname: "/catalog" | "/catalog/products"): CatalogQuery {
  if (admitsRouteQuery(params, ["mode", "city", "vertical", "q", "cursor"]) && params.mode === "marketplace") {
    const { mode: _mode, ...scope } = params;
    return { kind: "marketplace", scope: parsePublicStoreBrowse(scope) };
  }
  if (pathname === "/catalog/products" && admitsRouteQuery(params, ["city", "storeQ", "storeCursor"])) {
    return { kind: "stores", scope: parsePublicStoreBrowse({ city: params.city, q: params.storeQ, cursor: params.storeCursor }) };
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
