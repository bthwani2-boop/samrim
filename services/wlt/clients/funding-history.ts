import { WltReadError } from "./errors.ts";
import { wltOperations } from "./generated/wlt-operations.ts";
import { readOwner } from "./transport.ts";
import type { CustomerFundingHistory, CustomerFundingTransaction } from "./types.ts";
import { actorValid, exactArray, exactRecord, fundingIdValid, int64YerValid, postgresUtcInstant } from "./validation.ts";

type FundingKey = Readonly<{ timestamp: string; fundingId: string }>;
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
function fundingKey(postedAt: unknown, fundingId: unknown): FundingKey | null {
  if (!fundingIdValid(fundingId)) return null;
  const timestamp = postgresUtcInstant(postedAt);
  return timestamp === null ? null : { timestamp, fundingId };
}
function strictlyOlder(key: FundingKey, previous: FundingKey): boolean {
  return key.timestamp < previous.timestamp ||
    (key.timestamp === previous.timestamp && key.fundingId < previous.fundingId);
}

// A single key representation retains PostgreSQL microseconds for ordering and emits the
// owner's Go RFC3339Nano cursor form without trailing fractional zeros.
// The cursor payload is bounded ASCII, including the validated funding ID.
function encodeCursor(key: FundingKey): string {
  const fraction = key.timestamp.slice(20).replace(/0+$/, "");
  const stamp = key.timestamp.slice(0, 19) + (fraction ? "." + fraction : "") + "Z";
  const text = stamp + "|" + key.fundingId;
  let result = "";
  let bits = 0;
  let buffer = 0;
  for (const char of text) {
    buffer = (buffer << 8) | char.charCodeAt(0);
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
function decodeCursor(cursor: unknown, status: 400 | 502): FundingKey {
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
      text += String.fromCharCode((buffer >>> bits) & 255);
    }
  }
  const [stamp, id, extra] = text.split("|");
  const key = extra === undefined ? fundingKey(stamp, id) : null;
  if (!key || encodeCursor(key) !== cursor) throw new WltReadError(status);
  return key;
}

function admitTransaction(value: unknown): { transaction: CustomerFundingTransaction; key: FundingKey } {
  const entry = exactRecord(value, ["fundingId", "amountYer", "postedAt"], ["reversesFundingId"]);
  const { fundingId, amountYer, postedAt } = entry;
  const key = fundingKey(postedAt, fundingId);
  if (!key || !fundingIdValid(fundingId) || !int64YerValid(amountYer, true) || typeof postedAt !== "string") {
    throw new WltReadError(502);
  }
  const transaction = { fundingId, amountYer, postedAt };
  if (!Object.hasOwn(entry, "reversesFundingId")) return { transaction, key };
  const original = entry.reversesFundingId;
  if (!fundingIdValid(original) || original === fundingId) throw new WltReadError(502);
  return { transaction: { ...transaction, reversesFundingId: original }, key };
}

function parsePage(value: unknown, boundary: FundingKey | null): CustomerFundingHistory {
  const { actorId, currency, items: rawItems, hasMore, nextCursor } =
    exactRecord(value, ["actorId", "currency", "items", "hasMore", "nextCursor"]);
  if (!actorValid(actorId) || currency !== "YER" || typeof hasMore !== "boolean") throw new WltReadError(502);
  const entries = exactArray(rawItems, 0, 10);
  if (hasMore ? typeof nextCursor !== "string" || entries.length !== 10 : nextCursor !== null) {
    throw new WltReadError(502);
  }

  const items: CustomerFundingTransaction[] = [];
  const byID = new Map<string, { transaction: CustomerFundingTransaction; key: FundingKey }>();
  const reversed = new Set<string>();
  let previous = boundary;
  for (const raw of entries) {
    const admitted = admitTransaction(raw);
    const { transaction, key } = admitted;
    if (byID.has(key.fundingId) || key.fundingId === boundary?.fundingId ||
        (previous && !strictlyOlder(key, previous))) throw new WltReadError(502);
    const target = transaction.reversesFundingId;
    if (target !== undefined) {
      if (reversed.has(target)) throw new WltReadError(502);
      reversed.add(target);
    }
    byID.set(key.fundingId, admitted);
    items.push(transaction);
    previous = key;
  }
  // The original may be outside this page; never invent it. Visible pairs
  // must nevertheless agree with the owner's immutable journal constraints.
  for (const { transaction, key } of byID.values()) {
    const target = transaction.reversesFundingId;
    if (target === undefined) continue;
    const original = byID.get(target);
    if (original && (original.transaction.reversesFundingId !== undefined ||
        original.transaction.amountYer !== transaction.amountYer ||
        original.key.timestamp > key.timestamp)) throw new WltReadError(502);
  }
  if (hasMore) {
    if (!previous || typeof nextCursor !== "string" || nextCursor !== encodeCursor(previous)) {
      throw new WltReadError(502);
    }
    return { actorId, currency, items, hasMore, nextCursor };
  }
  return { actorId, currency, items, hasMore, nextCursor: null };
}

export function parseCustomerFundingHistory(value: unknown, requestedCursor?: string): CustomerFundingHistory {
  const boundary = requestedCursor === undefined ? null : decodeCursor(requestedCursor, 502);
  return parsePage(value, boundary);
}

export async function readCurrentCustomerWalletTransactions(
  origin: string, bearer: string, signal: AbortSignal, cursor?: string,
): Promise<CustomerFundingHistory> {
  const boundary = cursor === undefined ? null : decodeCursor(cursor, 400);
  const operation = wltOperations.listCurrentCustomerWalletTransactions;
  const value = await readOwner(origin, bearer, operation.method, operation.path, signal, cursor);
  return parsePage(value, boundary);
}
