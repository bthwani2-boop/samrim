/** Operator URL state for DSH public reads. No HTTP relay or owner authority. */
import { isPublicId, normalizePublicSearch } from "@bthwani/dsh";
import { admitsRouteQuery } from "../route-admission/query.ts";

type QueryParams = Record<string, string | string[] | undefined>;
type SearchPage = Readonly<{ query: string; cursor?: string }>;
export type StoreBrowse = SearchPage & Readonly<{ city: string; vertical?: string | undefined }>;
type OfferBrowse = SearchPage & Readonly<{ storeId: string }>;
type OfferFilter = Readonly<{ offerQuery?: string | undefined }>;
type StoreDetail = StoreBrowse & OfferFilter & Readonly<{ storeId: string }>;

export function parseOperatorHomeCity(params: QueryParams): string | null {
  if (!admitsRouteQuery(params, ["city"])) return null;
  const { city } = params;
  if (city === undefined || city === "") return "";
  return isPublicId(city) ? city : null;
}

export const publicSearchInputTitle = "استخدم ٨٠ حرفًا أو أقل دون محارف غير صالحة.";

function page(query: unknown, cursor: unknown): SearchPage | null {
  const text = normalizePublicSearch(query === undefined ? "" : query);
  if (text === null || (cursor !== undefined &&
      (typeof cursor !== "string" || !/^[A-Za-z0-9_-]{1,512}$/.test(cursor)))) return null;
  return { query: text, ...(typeof cursor === "string" ? { cursor } : {}) };
}

export function parsePublicStoreBrowse(params: QueryParams): StoreBrowse | null {
  if (!admitsRouteQuery(params, ["city", "q", "vertical", "cursor"])) return null;
  const { city, q, cursor } = params;
  const vertical = params.vertical === "" ? undefined : params.vertical;
  if (city === undefined && q === undefined && cursor === undefined && vertical === undefined) {
    return { city: "", query: "" };
  }
  const scope = page(q, cursor);
  if (!isPublicId(city) || !scope || (vertical !== undefined && !isPublicId(vertical))) return null;
  return { city, ...scope, ...(vertical === undefined ? {} : { vertical }) };
}

export function parsePublishedOfferQuery(params: QueryParams): OfferBrowse | null {
  if (!admitsRouteQuery(params, ["store", "q", "cursor"])) return null;
  const { store, q, cursor } = params;
  if (store === undefined && q === undefined && cursor === undefined) return { storeId: "", query: "" };
  const scope = page(q, cursor);
  return isPublicId(store) && scope ? { storeId: store, ...scope } : null;
}

export function parsePublicVerticalQuery(params: QueryParams): StoreBrowse | null {
  return admitsRouteQuery(params, ["city", "cursor"]) ? parsePublicStoreBrowse(params) : null;
}

export function parseCatalogTaxonomyQuery(params: QueryParams): { vertical: string; after?: string; verticalAfter?: string } | null {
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

export function parsePublicCatalogQuery(params: QueryParams, pathname: "/catalog" | "/catalog/products"): CatalogQuery {
  if (admitsRouteQuery(params, ["mode", "city", "vertical", "q", "cursor"]) && params.mode === "marketplace") {
    const { mode: _mode, ...scope } = params;
    return { kind: "marketplace", scope: parsePublicStoreBrowse(scope) };
  }
  if (pathname === "/catalog/products" && admitsRouteQuery(params, ["city", "storeQ", "storeCursor"])) {
    return { kind: "stores", scope: parsePublicStoreBrowse({ city: params.city, q: params.storeQ, cursor: params.storeCursor }) };
  }
  return { kind: "offers", scope: parsePublishedOfferQuery(params) };
}

export function parsePublicStoreDetail(storeId: string, params: QueryParams): StoreDetail | null {
  if (!isPublicId(storeId) || !admitsRouteQuery(params, ["city", "q", "vertical", "cursor", "offerQ"])) return null;
  const { offerQ, ...directory } = params;
  const scope = parsePublicStoreBrowse(directory);
  const offerQuery = normalizePublicSearch(offerQ === undefined ? "" : offerQ);
  return scope?.city && offerQuery !== null
    ? { storeId, ...scope, ...(offerQuery ? { offerQuery } : {}) } : null;
}

function queryParams(scope: SearchPage, key: "city" | "store", id: string): URLSearchParams {
  const result = new URLSearchParams({ [key]: id });
  if (scope.query) result.set("q", scope.query);
  return result;
}

function directoryParams(scope: StoreBrowse): URLSearchParams {
  const result = queryParams(scope, "city", scope.city);
  if (scope.vertical) result.set("vertical", scope.vertical);
  if (scope.cursor) result.set("cursor", scope.cursor);
  return result;
}

export function publicStorePageHref(scope: StoreBrowse): string {
  return "/merchants/public-stores?" + directoryParams(scope).toString();
}

export function publicStoreDetailHref(storeId: string, scope: StoreBrowse & OfferFilter): string {
  const params = directoryParams(scope);
  if (scope.offerQuery) params.set("offerQ", scope.offerQuery);
  return "/merchants/public-stores/" + encodeURIComponent(storeId) + "?" + params.toString();
}

export function publishedOfferHref(scope: OfferBrowse, pathname: "/catalog" | "/catalog/products" = "/catalog"): string {
  const params = queryParams(scope, "store", scope.storeId);
  if (scope.cursor) params.set("cursor", scope.cursor);
  return pathname + "?" + params.toString();
}


export function marketplaceOfferHref(scope: StoreBrowse, pathname: "/catalog" | "/catalog/products"): string {
  const params = directoryParams(scope);
  params.set("mode", "marketplace");
  return pathname + "?" + params.toString();
}
