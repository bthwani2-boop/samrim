// A wallet aggregate is a nonnegative decimal projection, not one bigint entry.
// Keep whole YER as exact text throughout the SDK.
export function aggregateYerValid(value: unknown): value is string {
  return typeof value === "string" && /^(0|[1-9][0-9]{0,37})$/.test(value);
}

// Every individual posting, allocation component and subscription uses the
// PostgreSQL bigint domain. Only individual zero-valued allocation legs admit zero.
export function int64YerValid(value: unknown, positive: boolean): value is string {
  return aggregateYerValid(value) && value.length <= 19 &&
    (!positive || value !== "0") && BigInt(value) <= 9223372036854775807n;
}

export function fundingIdValid(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9._-]{8,128}$/.test(value);
}

// One exact PostgreSQL microsecond domain. Reads must use UTC with at
// most six fraction digits. Proposal inputs may also use RFC 3339 offsets
// and trailing zero precision, but neither profile may round a value.
const financialStamp = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.([0-9]{1,6}0*))?(Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])$/;

export function postgresFinancialInstant(value: unknown, profile: "read" | "proposal" = "read"): string | null {
  if (typeof value !== "string") return null;
  const match = financialStamp.exec(value);
  if (!match || match[0] !== value) return null;
  const [, seconds = "", fraction = "", zone = ""] = match;
  if (profile === "read" && (zone !== "Z" || fraction.length > 6)) return null;
  const local = Date.parse(seconds + "Z");
  if (!Number.isFinite(local) || new Date(local).toISOString().slice(0, 19) !== seconds) return null;
  const instant = new Date(seconds + zone);
  const year = instant.getUTCFullYear();
  if (!(year >= 1 && year <= 9999)) return null;
  const utc = instant.toISOString().slice(0, 19);
  if (utc === "0001-01-01T00:00:00" && !/[1-9]/.test(fraction)) return null;
  return utc + "." + fraction.slice(0, 6).padEnd(6, "0");
}
