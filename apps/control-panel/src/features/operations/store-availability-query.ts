import { isPublicId } from "@bthwani/dsh";
import { admitsRouteQuery } from "../route-admission/query.ts";

/** A private Store read must never accept a caller-provided actor, role or upstream URL. */
export function parseStoreAvailabilityQuery(
  query: Record<string, string | string[] | undefined>,
): string | null {
  if (!admitsRouteQuery(query, ["storeId"])) return null;
  if (!Object.hasOwn(query, "storeId")) return "";
  const id = query.storeId;
  return isPublicId(id) ? id : null;
}
