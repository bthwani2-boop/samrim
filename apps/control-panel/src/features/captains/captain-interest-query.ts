/** Browser URL state only; DSH SDK owns filter semantics and wire admission. */
import { type CaptainVehicleType, captainInterestFilterQuery, type OperatorCaptainInterestFilter } from "@bthwani/dsh";
import { admitsRouteQuery } from "../route-admission/query.ts";

type Query = Record<string, string | string[] | undefined>;
export const captainInterestRoute = "/captains/registrations";
const browserKeys = ["city", "vehicle", "contacted", "before"];

export function parseCaptainInterestQuery(query: Query): OperatorCaptainInterestFilter | null {
  if (!admitsRouteQuery(query, browserKeys)) return null;
  const { city, vehicle, contacted, before } = query;
  if ((city !== undefined && typeof city !== "string") ||
      (vehicle !== undefined && typeof vehicle !== "string") ||
      (contacted !== undefined && contacted !== "true" && contacted !== "false") ||
      (before !== undefined && (typeof before !== "string" || !/^[1-9][0-9]*$/.test(before) ||
        String(Number(before)) !== before))) return null;
  const filter: OperatorCaptainInterestFilter = {
    limit: 20,
    ...(city === undefined ? {} : { city }),
    ...(vehicle === undefined ? {} : { vehicle: vehicle as CaptainVehicleType }),
    ...(contacted === undefined ? {} : { contacted: contacted === "true" }),
    ...(before === undefined ? {} : { before: Number(before) }),
  };
  return captainInterestFilterQuery(filter) ? filter : null;
}

export function captainInterestHref(filter: OperatorCaptainInterestFilter, before?: number): string | null {
  const scope = { ...filter, limit: 20 };
  delete scope.before;
  if (before !== undefined) scope.before = before;
  const query = captainInterestFilterQuery(scope);
  if (!query) return null;
  query.delete("limit");
  return query.size ? captainInterestRoute + "?" + query.toString() : captainInterestRoute;
}

export function captainInterestSearch(city: string, vehicle: string, contacted: string): string | null {
  // Match the Go owner's White_Space domain without backtracking through
  // interior whitespace. The SDK remains responsible for filter admission.
  const whitespace = /\p{White_Space}/u;
  let start = 0;
  let end = city.length;
  while (start < end && whitespace.test(city.charAt(start))) start++;
  while (end > start && whitespace.test(city.charAt(end - 1))) end--;
  const chosen = city.slice(start, end);
  const filter = parseCaptainInterestQuery({
    ...(chosen ? { city: chosen } : {}),
    ...(vehicle ? { vehicle } : {}),
    ...(contacted ? { contacted } : {}),
  });
  return filter ? captainInterestHref(filter) : null;
}
