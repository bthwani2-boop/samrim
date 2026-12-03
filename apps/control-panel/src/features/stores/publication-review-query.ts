import { isPublicId, publicationReviewCursorStoreId, type StoreRegistrationRelation } from "@bthwani/dsh";
import { admitsRouteQuery } from "../route-admission/query.ts";

export type PublicationReviewScope = Readonly<{ city: string; relation: StoreRegistrationRelation; after?: string }>;

export function parsePublicationReviewScope(input: Record<string, string | string[] | undefined>): PublicationReviewScope | null {
  if (!admitsRouteQuery(input, ["city", "relation", "after"])) return null;
  const { city, relation, after } = input;
  if (city === undefined && relation === undefined && after === undefined) return { city: "", relation: "MARKETPLACE" };
  if (!isPublicId(city) ||
    (relation !== "MARKETPLACE" && relation !== "DIRECT") ||
    (after !== undefined && (typeof after !== "string" || !publicationReviewCursorStoreId(after, city, relation)))) return null;
  return { city, relation, ...(after ? { after } : {}) };
}

export function isReviewStoreInScope(storeId: string, scope: PublicationReviewScope): boolean {
  const afterStoreId = scope.after === undefined ? "" : publicationReviewCursorStoreId(scope.after, scope.city, scope.relation);
  return Boolean(scope.city && isPublicId(storeId) && afterStoreId !== undefined && storeId > afterStoreId);
}

export function publicationReviewHref(scope: PublicationReviewScope, storeId?: string): string {
  const query = new URLSearchParams({ city: scope.city, relation: scope.relation });
  if (scope.after) query.set("after", scope.after);
  const route = storeId ? `/merchants/stores/${encodeURIComponent(storeId)}` : "/merchants/joining";
  return `${route}?${query.toString()}`;
}
