import { trimOwnerWhitespace } from "./wire-values.ts";

/** DSH policy audit text, matching Go owner normalization and PostgreSQL text.
 * Preserve the stricter fulfillment/registration control-character profiles. */
export function isPolicyReason(value: unknown, controlsForbidden: boolean): value is string {
  if (typeof value !== "string" || value.includes("\u0000") || /\p{Cs}/u.test(value) || [...value].length > 300) return false;
  const normalized = trimOwnerWhitespace(value);
  return normalized.length > 0 && (!controlsForbidden || !/\p{Cc}/u.test(normalized));
}
