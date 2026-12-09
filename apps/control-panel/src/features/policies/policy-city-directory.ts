import { dshDevelopmentBrowserOrigin, listPublicCities, mergePublicPage } from "@bthwani/dsh";
import { createHttpDeadline } from "@bthwani/http-json";

export type PolicyCityDirectory = Readonly<{
  cities: readonly { value: string; label: string }[];
  status: "current" | "unavailable";
}>;

const pageLimit = 50;
const pageBudget = 10;

// All pages must be admitted by the DSH SDK sequence contract within the
// original traversal budget, before any selection is offered.
export async function loadPolicyCities(caller?: AbortSignal): Promise<PolicyCityDirectory> {
  const unavailable: PolicyCityDirectory = { cities: [], status: "unavailable" };
  const origin = dshDevelopmentBrowserOrigin;
  if (!origin) return unavailable;
  const deadline = createHttpDeadline(5000);
  const signal = AbortSignal.any([AbortSignal.timeout(5000), ...(caller ? [caller] : [])]);
  const cursors = new Set<string>();
  let cities: readonly string[] = [];
  let cursor: string | undefined;
  let revision: number | undefined;
  const current = () => !signal.aborted && deadline.remaining() > 0;

  try {
    for (let remaining = pageBudget; remaining > 0; remaining--) {
      if (!current()) return unavailable;
      const page = await listPublicCities(origin, {
        limit: pageLimit, signal, ...(cursor === undefined ? {} : { cursor }),
      });
      if (!current()) return unavailable;
      const merged = mergePublicPage(cities, revision, cursor, page, value => value, cursors);
      if (merged === null) return unavailable;
      cities = merged;
      revision = page.revision;
      if (cursor !== undefined) cursors.add(cursor);
      if (page.nextCursor === undefined) return {
        cities: cities.map(value => ({ value, label: policyCityLabel(value) })), status: "current",
      };
      cursor = page.nextCursor;
    }
  } catch {
    // An interrupted read is not an authoritative empty directory.
    return unavailable;
  }
  return unavailable;
}

function policyCityLabel(city: string): string {
  if (city === "sanaa") return "صنعاء";
  if (city === "aden") return "عدن";
  return city;
}
