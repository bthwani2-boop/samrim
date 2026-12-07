import { isPublicId } from "@bthwani/dsh";
import { captureJsonRecord } from "@bthwani/http-json";

/** A private Store read must never accept a caller-provided actor, role or upstream URL. */
export function parseStoreAvailabilityQuery(
  input: unknown,
): string | null {
  const query = captureJsonRecord(input, [], ["storeId"]);
  if (!query) return null;
  if (!Object.hasOwn(query, "storeId")) return "";
  const id = query.storeId;
  return isPublicId(id) ? id : null;
}
