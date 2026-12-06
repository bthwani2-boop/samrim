import { isDshOpaqueCursor, normalizePublicSearch } from "@bthwani/dsh";

export type PublicSearchPage = Readonly<{ query: string; cursor?: string }>;

export const publicSearchInputTitle = "استخدم ٨٠ حرفًا أو أقل دون محارف غير صالحة.";

export function parsePublicSearchPage(query: unknown, cursor: unknown): PublicSearchPage | null {
  const text = normalizePublicSearch(query === undefined ? "" : query);
  if (text === null || (cursor !== undefined &&
      !isDshOpaqueCursor(cursor))) return null;
  return { query: text, ...(typeof cursor === "string" ? { cursor } : {}) };
}

export function publicSearchParams(scope: PublicSearchPage, key: "city" | "store", id: string): URLSearchParams {
  const result = new URLSearchParams({ [key]: id });
  if (scope.query) result.set("q", scope.query);
  return result;
}
