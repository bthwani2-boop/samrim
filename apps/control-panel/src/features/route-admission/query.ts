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
