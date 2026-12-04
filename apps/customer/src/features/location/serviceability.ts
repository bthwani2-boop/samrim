import { isPublicId, normalizePublicSearch, publicSearchScalarLimit } from "@bthwani/dsh";

/** Normalize a browse-route selector, using the owner's public ID domain. */
export function normalizeBrowseId(value: string): string {
  const normalized = value.trim().toLowerCase();
  return isPublicId(normalized) ? normalized : "";
}

/** Store route identifiers follow DSH's PublicId contract; never coerce an alias. */
export function readPublicStoreId(value: unknown): string | null {
  return isPublicId(value) ? value : null;
}

export const INVALID_PUBLIC_SEARCH_MESSAGE = "عبارة البحث غير صالحة. استخدم ٨٠ حرفًا أو أقل دون محارف غير صالحة.";

/** Keep one excess scalar visible so an oversized paste is rejected, not submitted as a different query. */
export function capturePublicSearchDraft(value: string): string {
  let end = 0;
  let count = 0;
  for (const scalar of value) {
    end += scalar.length;
    if (++count > publicSearchScalarLimit) break;
  }
  return value.slice(0, end);
}

export type BrowseParams = { city?: string | string[]; q?: string | string[]; vertical?: string | string[]; mode?: string | string[] };

export function readStoreBrowseScope(params: BrowseParams, defaultCity: string) {
  const city = typeof params.city === "string" ? normalizeBrowseId(params.city) : "";
  const vertical = typeof params.vertical === "string" ? normalizeBrowseId(params.vertical) : "";
  return {
    city: city || defaultCity,
    ...(vertical ? { vertical } : {}),
    ...(params.mode === "offers" ? { mode: "offers" as const } : {}),
    q: normalizePublicSearch(params.q) ?? "",
  };
}

export function serviceCityLabel(city: string): string {
  switch (city) {
    case "sanaa": return "صنعاء";
    case "aden": return "عدن";
    default: return city;
  }
}

export function publicVerticalLabel(vertical: string): string {
  switch (vertical) {
    case "grocery": return "المقاضي";
    case "restaurant": return "المطاعم";
    case "pharmacy": return "الصيدليات";
    default: return vertical;
  }
}
