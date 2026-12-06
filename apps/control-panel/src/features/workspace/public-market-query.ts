import { isPublicId } from "@bthwani/dsh";
import { admitsRouteQuery, type RouteQuery } from "../route-admission/query.ts";

export function parseOperatorHomeCity(params: RouteQuery): string | null {
  if (!admitsRouteQuery(params, ["city"])) return null;
  const { city } = params;
  if (city === undefined || city === "") return "";
  return isPublicId(city) ? city : null;
}
