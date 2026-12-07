import { WltReadError } from "./errors.ts";
import { fundingIdValid, postgresFinancialInstant } from "./financial-domain.ts";

export type FundingKey = Readonly<{ timestamp: string; fundingId: string }>;
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
export function fundingKey(postedAt: unknown, fundingId: unknown): FundingKey | null {
  if (!fundingIdValid(fundingId)) return null;
  const timestamp = postgresFinancialInstant(postedAt);
  return timestamp === null ? null : { timestamp, fundingId };
}
// A single key representation retains PostgreSQL microseconds for ordering and emits the
// owner's Go RFC3339Nano cursor form without trailing fractional zeros.
// The cursor payload is bounded ASCII, including the validated funding ID.
export function encodeFundingHistoryCursor(key: FundingKey): string {
  if (typeof key.timestamp !== "string" || key.timestamp.length !== 26) throw new WltReadError(502);
  const admitted = fundingKey(key.timestamp + "Z", key.fundingId);
  if (!admitted || admitted.timestamp !== key.timestamp) throw new WltReadError(502);
  let end = admitted.timestamp.length;
  while (end > 20 && admitted.timestamp.charAt(end - 1) === "0") end--;
  const fraction = admitted.timestamp.slice(20, end);
  const stamp = admitted.timestamp.slice(0, 19) + (fraction ? "." + fraction : "") + "Z";
  const text = stamp + "|" + admitted.fundingId;
  let result = "";
  let bits = 0;
  let buffer = 0;
  for (const char of text) {
    const code = char.codePointAt(0);
    if (code === undefined || code > 127) throw new WltReadError(502);
    buffer = (buffer << 8) | code;
    bits += 8;
    while (bits >= 6) {
      bits -= 6;
      result += alphabet.charAt((buffer >>> bits) & 63);
    }
  }
  if (bits > 0) result += alphabet.charAt((buffer << (6 - bits)) & 63);
  return result;
}

// Check the complete caller key before dispatch. Re-encoding also rejects
// alternate spellings, excess fractional zeros and nonzero unused bits,
// independent of platform-specific permissive base64 decoding.
export function decodeFundingHistoryCursor(cursor: unknown, status: 400 | 502): FundingKey {
  if (typeof cursor !== "string" || !/^[A-Za-z0-9_-]{20,240}$/.test(cursor)) {
    throw new WltReadError(status);
  }
  let text = "";
  let buffer = 0;
  let bits = 0;
  for (const char of cursor) {
    buffer = (buffer << 6) | alphabet.indexOf(char);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      text += String.fromCodePoint((buffer >>> bits) & 255);
    }
  }
  const [stamp, id, extra] = text.split("|");
  const key = extra === undefined ? fundingKey(stamp, id) : null;
  if (!key || encodeFundingHistoryCursor(key) !== cursor) throw new WltReadError(status);
  return key;
}
