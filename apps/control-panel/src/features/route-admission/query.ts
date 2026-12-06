import { isDshOpaqueCursor, normalizePublicSearch } from "@bthwani/dsh";

export type RouteQuery = Record<string, string | string[] | undefined>;
export type PublicSearchPage = Readonly<{ query: string; cursor?: string }>;

/** Exact representation of resolved Next page searchParams; domain values remain with each route. */
export function admitsRouteQuery(query: unknown, keys: readonly string[]): boolean {
  if (query === null || typeof query !== "object" || Array.isArray(query)) return false;
  const prototype = Object.getPrototypeOf(query);
  if (prototype !== null && prototype !== Object.prototype) return false;
  for (const key of Reflect.ownKeys(query)) {
    if (typeof key !== "string" || !keys.includes(key)) return false;
    const field = Object.getOwnPropertyDescriptor(query, key);
    if (!field?.enumerable || !Object.hasOwn(field, "value")) return false;
  }
  return keys.every(key => !(key in query) || Object.hasOwn(query, key));
}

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
