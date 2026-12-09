import { isPublicId, normalizePublicSearch, publicSearchScalarLimit } from "@bthwani/dsh";

/** Normalize a browse-route selector, using the owner's public ID domain. */
export function normalizeBrowseId(value: string): string {
  const normalized = value.trim().toLowerCase();
  return isPublicId(normalized) ? normalized : "";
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
  const query = normalizePublicSearch(params.q === undefined ? "" : params.q);
  // Return-navigation context may discard an unusable optional selector.
  // A directory visit must instead observe the rejection before opening any reads.
  return {
    scope: {
      city: city || defaultCity,
      ...(vertical ? { vertical } : {}),
      ...(params.mode === "offers" ? { mode: "offers" as const } : {}),
      q: query ?? "",
    },
    searchRejected: query === null,
  };
}

export function publicVerticalLabel(vertical: string): string {
  switch (vertical) {
    case "grocery": return "المقاضي";
    case "restaurant": return "المطاعم";
    case "pharmacy": return "الصيدليات";
    default: return vertical;
  }
}
