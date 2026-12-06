import { isIdentityActorId } from "@bthwani/identity";
import { WltReadError } from "./errors.ts";
import { wltOperations } from "./generated/wlt-operations.ts";
import { readOwner } from "./transport.ts";
import type { FundingHistory, FundingTransaction } from "./types.ts";
import { exactArray, exactRecord, fundingIdValid, int64YerValid, postgresFinancialInstant } from "./validation.ts";

type FundingKey = Readonly<{ timestamp: string; fundingId: string }>;
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
function fundingKey(postedAt: unknown, fundingId: unknown): FundingKey | null {
  if (!fundingIdValid(fundingId)) return null;
  const timestamp = postgresFinancialInstant(postedAt);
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
export function decodeCursor(cursor: unknown, status: 400 | 502): FundingKey {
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

function admitTransaction(value: unknown): { transaction: FundingTransaction; key: FundingKey } {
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

// One relationship rule for wire pages and accumulated funding history.
// A partial history may omit the original, a complete history may not.
function assertFundingRelationships(items: readonly FundingTransaction[], complete: boolean): void {
  const byID = new Map<string, FundingTransaction>();
  const reversed = new Set<string>();
  for (const item of items) {
    if (byID.has(item.fundingId)) throw new WltReadError(502);
    byID.set(item.fundingId, item);
    const target = item.reversesFundingId;
    if (target !== undefined) {
      if (target === item.fundingId || reversed.has(target)) throw new WltReadError(502);
      reversed.add(target);
    }
  }
  for (const item of items) {
    const target = item.reversesFundingId;
    if (target === undefined) continue;
    const original = byID.get(target);
    if (original === undefined) {
      if (complete) throw new WltReadError(502);
      continue;
    }
    const originalTime = postgresFinancialInstant(original.postedAt);
    const reversalTime = postgresFinancialInstant(item.postedAt);
    if (original.reversesFundingId !== undefined || original.amountYer !== item.amountYer ||
        originalTime === null || reversalTime === null || originalTime > reversalTime) {
      throw new WltReadError(502);
    }
  }
}

// One sequence admission for bounded owner pages and accumulated history.
function admitHistory(value: unknown, boundary: FundingKey | null, accumulated: boolean): FundingHistory {
  const { actorId, currency, items: rawItems, hasMore, nextCursor } =
    exactRecord(value, ["actorId", "currency", "items", "hasMore", "nextCursor"]);
  if (!isIdentityActorId(actorId) || currency !== "YER" || typeof hasMore !== "boolean") throw new WltReadError(502);
  const entries = exactArray(rawItems, 0, accumulated ? Number.MAX_SAFE_INTEGER : 10);
  if (hasMore
    ? typeof nextCursor !== "string" || entries.length === 0 || entries.length % 10 !== 0
    : nextCursor !== null) throw new WltReadError(502);

  const items: FundingTransaction[] = [];
  let previous = boundary;
  for (const raw of entries) {
    const { transaction, key } = admitTransaction(raw);
    if (key.fundingId === boundary?.fundingId || (previous && !strictlyOlder(key, previous))) throw new WltReadError(502);
    items.push(transaction);
    previous = key;
  }
  if (hasMore) {
    if (!previous || typeof nextCursor !== "string" || nextCursor !== encodeCursor(previous)) throw new WltReadError(502);
    return { actorId, currency, items, hasMore, nextCursor };
  }
  return { actorId, currency, items, hasMore, nextCursor: null };
}

// Independently valid pages may not form a valid continuation. The owner's
// lookahead proves an older immutable entry exists; an empty response to that
// known cursor contradicts the prior evidence, even if a standalone cursor
// request may legitimately return an empty page.
export function mergeFundingHistory(current: FundingHistory, next: FundingHistory): FundingHistory {
  const prefix = admitHistory(current, null, true);
  if (!prefix.hasMore || prefix.nextCursor === null) throw new WltReadError(502);
  const continuation = admitHistory(next, decodeCursor(prefix.nextCursor, 502), false);
  if (continuation.actorId !== prefix.actorId || continuation.currency !== prefix.currency ||
      continuation.items.length === 0) throw new WltReadError(502);
  const items = [...prefix.items, ...continuation.items];
  assertFundingRelationships(items, !continuation.hasMore);
  return { ...continuation, items };
}

function parsePage(value: unknown, boundary: FundingKey | null): FundingHistory {
  const result = admitHistory(value, boundary, false);
  assertFundingRelationships(result.items, boundary === null && !result.hasMore);
  return result;
}

export function parseFundingHistory(value: unknown, requestedCursor?: string): FundingHistory {
  const boundary = requestedCursor === undefined ? null : decodeCursor(requestedCursor, 502);
  return parsePage(value, boundary);
}

// Compare two admitted observations of the same immutable journal. A fresh
// head may contain newly posted entries and displace older rows, but it cannot
// rewrite a known identity or omit a row covered by the fresh keyset range.
// This is presentation admission, not a local ledger or persisted history.
export function reconcileFundingHistory(previous: FundingHistory, incoming: FundingHistory,
  retainContinuation: boolean): { history: FundingHistory; retained: boolean } {
  const prior = admitHistory(previous, null, true);
  assertFundingRelationships(prior.items, !prior.hasMore);
  const next = parsePage(incoming, null);
  if (prior.actorId !== next.actorId || prior.currency !== next.currency ||
      (prior.hasMore && !next.hasMore)) throw new WltReadError(502);

  const byID = new Map(next.items.map(item => [item.fundingId, item]));
  const tail = next.items.at(-1);
  const boundary = tail ? fundingKey(tail.postedAt, tail.fundingId) : null;
  const sameFact = (a: FundingTransaction, b: FundingTransaction) =>
    a.fundingId === b.fundingId && a.amountYer === b.amountYer &&
    postgresFinancialInstant(a.postedAt) === postgresFinancialInstant(b.postedAt) &&
    a.reversesFundingId === b.reversesFundingId;
  for (const known of prior.items) {
    const observed = byID.get(known.fundingId);
    if (observed) {
      if (!sameFact(known, observed)) throw new WltReadError(502);
      continue;
    }
    const key = fundingKey(known.postedAt, known.fundingId);
    if (!next.hasMore || !boundary || !key || !strictlyOlder(key, boundary)) throw new WltReadError(502);
    byID.set(known.fundingId, known);
  }
  // Visible cross-observation reversal links must agree even if one row was
  // displaced from the fresh head. A partial union does not prove absence.
  assertFundingRelationships([...byID.values()], false);

  const retained = retainContinuation && prior.items.length > next.items.length &&
    next.hasMore && next.items.every((item, i) => {
      const known = prior.items[i];
      return known !== undefined && sameFact(known, item);
    });
  return { history: retained ? prior : next, retained };
}

async function readFundingHistory(
  operation: typeof wltOperations.listCurrentCustomerWalletTransactions | typeof wltOperations.listCurrentCaptainPersonalFundingTransactions,
  origin: string, bearer: string, expectedActorId: string, signal: AbortSignal, cursor?: string,
): Promise<FundingHistory> {
  if (!isIdentityActorId(expectedActorId)) throw new WltReadError(400);
  const boundary = cursor === undefined ? null : decodeCursor(cursor, 400);
  const value = await readOwner(origin, bearer, operation.method, operation.path, signal, cursor);
  const history = parsePage(value, boundary);
  if (history.actorId !== expectedActorId) throw new WltReadError(502);
  return history;
}

export function readCurrentCustomerWalletTransactions(
  origin: string, bearer: string, expectedActorId: string, signal: AbortSignal, cursor?: string,
): Promise<FundingHistory> {
  return readFundingHistory(wltOperations.listCurrentCustomerWalletTransactions, origin, bearer, expectedActorId, signal, cursor);
}

export function readCurrentCaptainPersonalFundingTransactions(
  origin: string, bearer: string, expectedActorId: string, signal: AbortSignal, cursor?: string,
): Promise<FundingHistory> {
  return readFundingHistory(wltOperations.listCurrentCaptainPersonalFundingTransactions, origin, bearer, expectedActorId, signal, cursor);
}
