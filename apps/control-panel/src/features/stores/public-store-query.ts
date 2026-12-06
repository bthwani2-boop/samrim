/** Store directory and Store-detail URL state. DSH owns public read admission. */
import { isPublicId, normalizePublicSearch } from "@bthwani/dsh";
import { admitsRouteQuery, type PublicSearchPage, parsePublicSearchPage, publicSearchParams, type RouteQuery } from "../route-admission/query.ts";

export type StoreBrowse = PublicSearchPage & Readonly<{ city: string; vertical?: string | undefined }>;
type OfferFilter = Readonly<{ offerQuery?: string | undefined }>;
type StoreDetail = StoreBrowse & OfferFilter & Readonly<{ storeId: string }>;

export function parsePublicStoreBrowse(params: RouteQuery): StoreBrowse | null {
  if (!admitsRouteQuery(params, ["city", "q", "vertical", "cursor"])) return null;
  const { city, q, cursor } = params;
  const vertical = params.vertical === "" ? undefined : params.vertical;
  if (city === undefined && q === undefined && cursor === undefined && vertical === undefined) {
    return { city: "", query: "" };
  }
  const scope = parsePublicSearchPage(q, cursor);
  if (!isPublicId(city) || !scope || (vertical !== undefined && !isPublicId(vertical))) return null;
  return { city, ...scope, ...(vertical === undefined ? {} : { vertical }) };
}

export function parsePublicStoreDetail(storeId: string, params: RouteQuery): StoreDetail | null {
  if (!isPublicId(storeId) || !admitsRouteQuery(params, ["city", "q", "vertical", "cursor", "offerQ"])) return null;
  const { offerQ, ...directory } = params;
  const scope = parsePublicStoreBrowse(directory);
  const offerQuery = normalizePublicSearch(offerQ === undefined ? "" : offerQ);
  return scope?.city && offerQuery !== null
    ? { storeId, ...scope, ...(offerQuery ? { offerQuery } : {}) } : null;
}

export function publicStoreDirectoryParams(scope: StoreBrowse): URLSearchParams {
  const result = publicSearchParams(scope, "city", scope.city);
  if (scope.vertical) result.set("vertical", scope.vertical);
  if (scope.cursor) result.set("cursor", scope.cursor);
  return result;
}

export function publicStorePageHref(scope: StoreBrowse): string {
  return "/merchants/public-stores?" + publicStoreDirectoryParams(scope).toString();
}

export function publicStoreDetailHref(storeId: string, scope: StoreBrowse & OfferFilter): string {
  const params = publicStoreDirectoryParams(scope);
  if (scope.offerQuery) params.set("offerQ", scope.offerQuery);
  return "/merchants/public-stores/" + encodeURIComponent(storeId) + "?" + params.toString();
}
