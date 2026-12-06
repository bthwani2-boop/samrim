import { isDateTime, ownerDateTimeParts } from "./owner-datetime.ts";
import { trimOwnerWhitespace } from "./wire-values.ts";

// Match the DSH registration policy owner, including one remaining closing
// transition for enabled policies. A zero revision is an unconfigured
// projection, never a committed registration policy or history row.
export function isRegistrationRevision(value: unknown, enabled: boolean): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 &&
    (!enabled || value < Number.MAX_SAFE_INTEGER);
}

export function isRegistrationTermsVersion(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9._-]{3,80}$/u.test(value);
}

function boundedText(value: unknown, limit: number): value is string {
  return typeof value === "string" && !/\p{Cs}/u.test(value) &&
    trimOwnerWhitespace(value).length > 0 && [...value].length <= limit;
}

export function isRegistrationTermsText(value: unknown): value is string {
  return boundedText(value, 4000) && !value.includes("\u0000");
}

export function isRegistrationReason(value: unknown): value is string {
  return boundedText(value, 300) && !/\p{Cc}/u.test(trimOwnerWhitespace(value));
}

export function isRegistrationTimestamp(value: unknown): value is string {
  // Go rejects the zero instant and dates outside the representable UTC
  // year range. Compare the whole second without rounding submillisecond
  // wire precision, then inspect the original fractional evidence.
  if (!isDateTime(value) || value.slice(0, 4) === "0000") return false;
  const { wholeSecond, significantFraction } = ownerDateTimeParts(value);
  const instant = new Date(wholeSecond);
  const year = instant.getUTCFullYear();
  return year >= 1 && year <= 9999 &&
    (instant.getTime() !== Date.parse("0001-01-01T00:00:00Z") || significantFraction.length !== 0);
}
