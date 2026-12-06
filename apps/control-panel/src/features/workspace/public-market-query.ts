import { isPublicId } from "@bthwani/dsh";
import { captureJsonRecord } from "@bthwani/http-json";

export function parseOperatorHomeCity(input: unknown): string | null {
  const params = captureJsonRecord(input, [], ["city"]);
  if (!params) return null;
  const { city } = params;
  if (city === undefined || city === "") return "";
  return isPublicId(city) ? city : null;
}
