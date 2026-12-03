import { isIdentityActorId } from "@bthwani/identity";
/** Private DSH catalog projection. A Merchant role is not a Store grant. */
import { DshPublicError, isPublicId } from "./client-core.ts";
import { dshOperations } from "./generated/dsh-operations.ts";
import { privateOwnerRequest } from "./private-owner-request.ts";

export type MerchantCatalogOffer = Readonly<{
  id: string;
  storeId: string;
  productId: string;
  productScope?: "SHARED" | "STORE_SCOPED";
  name: string;
  variantId: string;
  priceYer: string;
  stockUnits: number;
  draftVersion: number;
  productActive: boolean;
  variantSellable: boolean;
  requiredAttributesValid: boolean;
  published: boolean;
  available: boolean;
}>;
export type MerchantCatalogPage = Readonly<{
  actorId: string;
  storeId: string;
  items: MerchantCatalogOffer[];
  nextCursor?: string;
}>;

const money = /^(0|[1-9][0-9]{0,18})$/;
function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && Object.keys(value).every(k => keys.includes(k));
}
function validOffer(value: unknown, storeId: string): value is MerchantCatalogOffer {
  const v = object(value);
  if (!isPublicId(storeId) || !v) return false;
  if (v.productScope !== undefined && v.productScope !== "SHARED" && v.productScope !== "STORE_SCOPED") return false;
  if (!exactKeys(v, [
    "id", "storeId", "productId", "name", "variantId", "priceYer", "stockUnits", "draftVersion",
    "productActive", "variantSellable", "requiredAttributesValid", "published", "available",
    ...(v.productScope === undefined ? [] : ["productScope"]),
  ])) return false;
  return isPublicId(v.id) &&
    v.storeId === storeId &&
    typeof v.productId === "string" && v.productId.length > 0 && v.productId.length <= 128 &&
    typeof v.variantId === "string" && v.variantId.length > 0 && v.variantId.length <= 128 &&
    typeof v.name === "string" && normalizeMerchantCatalogDraftName(v.name).length > 0 &&
    [...v.name].length <= 160 &&
    typeof v.priceYer === "string" && money.test(v.priceYer) &&
    BigInt(v.priceYer) <= 9223372036854775807n &&
    typeof v.stockUnits === "number" && Number.isInteger(v.stockUnits) && v.stockUnits >= 0 && v.stockUnits <= 2147483647 &&
    typeof v.draftVersion === "number" && Number.isSafeInteger(v.draftVersion) && v.draftVersion >= 1 &&
    ["productActive", "variantSellable", "requiredAttributesValid", "published", "available"]
      .every(k => typeof v[k] === "boolean");
}
export type MerchantCatalogStatus = "published" | "unpublished" | "available" | "unavailable" | "stockout";

export function validMerchantCatalogStatus(value: unknown): value is MerchantCatalogStatus {
  return value === "published" || value === "unpublished" || value === "available" ||
    value === "unavailable" || value === "stockout";
}

function matchesStatus(offer: MerchantCatalogOffer, status: MerchantCatalogStatus): boolean {
  const available = offer.published && offer.available && offer.productActive &&
    offer.variantSellable && offer.requiredAttributesValid && BigInt(offer.priceYer) > 0n && offer.stockUnits > 0;
  switch (status) {
    case "published": return offer.published;
    case "unpublished": return !offer.published;
    case "available": return available;
    case "unavailable": return offer.published && !available;
    case "stockout": return offer.published && offer.stockUnits === 0;
  }
}

type CatalogPageOptions = {
  cursor?: string;
  limit?: number;
  query?: string;
  status?: MerchantCatalogStatus;
};

const defaultCatalogPageSize = 20;
const maxCatalogPageSize = 50;
// The full bounded projection can exceed the generic private response limit:
// 50 rows, each with 160 Unicode name scalars and two bounded identifiers.
const catalogPageByteLimit = 256 * 1024;

export function validMerchantCatalogSearch(query: string): boolean {
  return typeof query === "string" && Array.from(query).length <= 80 && !query.includes("\u0000") && !/[\uD800-\uDFFF]/u.test(query);
}

function validCatalogPageScope(actorId: string, storeId: string, options: CatalogPageOptions): boolean {
  return isIdentityActorId(actorId) && isPublicId(storeId) &&
    (options.query === undefined || validMerchantCatalogSearch(options.query)) &&
    (options.status === undefined || validMerchantCatalogStatus(options.status)) &&
    (options.cursor === undefined || isPublicId(options.cursor)) &&
    (options.limit === undefined || (Number.isInteger(options.limit) && options.limit >= 1 && options.limit <= maxCatalogPageSize));
}

export function parseMerchantCatalogPage(
  payload: unknown, actorId: string, storeId: string, options: CatalogPageOptions = {},
): MerchantCatalogPage {
  const value = object(payload);
  const limit = options.limit ?? defaultCatalogPageSize;
  const { cursor, status } = options;
  if (!validCatalogPageScope(actorId, storeId, options) || !value ||
    !exactKeys(value, value.nextCursor === undefined ? ["actorId", "storeId", "items"] :
      ["actorId", "storeId", "items", "nextCursor"]) ||
    value.actorId !== actorId || value.storeId !== storeId ||
    !Array.isArray(value.items) || value.items.length > limit) {
    throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  }
  let last = cursor ?? "";
  for (const item of value.items) {
    if (!validOffer(item, storeId) || item.id <= last ||
      (status !== undefined && !matchesStatus(item, status))) {
      throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
    }
    last = item.id;
  }
  if (value.nextCursor !== undefined &&
    (value.items.length !== limit || value.nextCursor !== last)) {
    throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  }
  return value as MerchantCatalogPage;
}

export async function listMerchantCatalog(
  origin: string, storeId: string, actorId: string, bearer: string,
  options: CatalogPageOptions & { signal?: AbortSignal } = {},
): Promise<MerchantCatalogPage> {
  if (!validCatalogPageScope(actorId, storeId, options)) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  const path = dshOperations.listCurrentMerchantStoreCatalog.path.replace("{storeID}", storeId);
  const params = new URLSearchParams();
  if (options.limit !== undefined) params.set("limit", String(options.limit));
  if (options.cursor !== undefined) params.set("cursor", options.cursor);
  if (options.query?.trim()) params.set("q", options.query);
  if (options.status !== undefined) params.set("status", options.status);
  const body = await privateOwnerRequest(origin, path + (params.size ? "?" + params.toString() : ""),
    bearer, "GET", undefined, options.signal, [200], catalogPageByteLimit);
  return parseMerchantCatalogPage(body, actorId, storeId, options);
}

export type MerchantCatalogDraftChange = Readonly<{
  operationId: string;
  name: string;
  priceYer: string;
  stockUnits: number;
}>;
export type MerchantCatalogDraftResult = Readonly<{
  offer: MerchantCatalogOffer;
  replay: boolean;
}>;
const operation = /^[A-Za-z0-9._-]{8,128}$/;

export function normalizeMerchantCatalogDraftName(name: string): string {
  // The DSH draft writer uses Go strings.TrimSpace, which uses Unicode White_Space.
  return name.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
}

export function validMerchantCatalogDraft(input: MerchantCatalogDraftChange): boolean {
  if (!input || typeof input.name !== "string" || typeof input.operationId !== "string") return false;
  const name = normalizeMerchantCatalogDraftName(input.name);
  return operation.test(input.operationId) &&
    name.length > 0 && [...name].length <= 160 &&
    !/[\p{Cc}\p{Cs}]/u.test(name) &&
    typeof input.priceYer === "string" && /^[1-9][0-9]{0,18}$/.test(input.priceYer) &&
    BigInt(input.priceYer) <= 9223372036854775807n &&
    typeof input.stockUnits === "number" && Number.isInteger(input.stockUnits) &&
    input.stockUnits >= 0 && input.stockUnits <= 2147483647;
}
export function parseMerchantCatalogDraftResult(
  payload: unknown, storeId: string, input: MerchantCatalogDraftChange,
): MerchantCatalogDraftResult {
  const value = object(payload);
  if (!value || !exactKeys(value, ["offer", "replay"]) ||
    typeof value.replay !== "boolean" || !validOffer(value.offer, storeId)) {
    throw new DshPublicError(502, "OPERATION_RESULT_UNKNOWN");
  }
  const offer = value.offer;
  if (offer.productScope === "SHARED" || offer.name !== normalizeMerchantCatalogDraftName(input.name) ||
    offer.priceYer !== input.priceYer || offer.stockUnits !== input.stockUnits ||
    offer.draftVersion !== 1 || offer.published || offer.available || offer.productActive ||
    offer.variantSellable || offer.requiredAttributesValid) {
    throw new DshPublicError(502, "OPERATION_RESULT_UNKNOWN");
  }
  return value as MerchantCatalogDraftResult;
}
export async function createMerchantCatalogDraft(
  origin: string, storeId: string, bearer: string, change: MerchantCatalogDraftChange,
  signal?: AbortSignal,
): Promise<MerchantCatalogDraftResult> {
  if (!isPublicId(storeId) || !validMerchantCatalogDraft(change)) {
    throw new DshPublicError(400, "INVALID_STORE_DRAFT");
  }
  const path = dshOperations.createCurrentMerchantCatalogDraft.path.replace("{storeID}", storeId);
  const body = await privateOwnerRequest(origin, path, bearer, "POST", change, signal, [200, 201]);
  return parseMerchantCatalogDraftResult(body, storeId, change);
}

export type MerchantCatalogDraftEditChange = Readonly<MerchantCatalogDraftChange & {
  expectedVersion: number;
}>;
export type MerchantCatalogDraftEditResult = MerchantCatalogDraftResult;

export function validMerchantCatalogDraftEdit(input: MerchantCatalogDraftEditChange): boolean {
  return validMerchantCatalogDraft(input) &&
    Number.isSafeInteger(input.expectedVersion) && input.expectedVersion >= 1 && input.expectedVersion < Number.MAX_SAFE_INTEGER;
}
export function parseMerchantCatalogDraftEditResult(
  payload: unknown, storeId: string, offerId: string,
  input: MerchantCatalogDraftEditChange,
): MerchantCatalogDraftEditResult {
  const value = object(payload);
  if (!value || !exactKeys(value, ["offer", "replay"]) ||
    typeof value.replay !== "boolean" || !validOffer(value.offer, storeId)) {
    throw new DshPublicError(502, "OPERATION_RESULT_UNKNOWN");
  }
  const offer = value.offer;
  if (offer.productScope === "SHARED" || offer.id !== offerId ||
    offer.draftVersion !== input.expectedVersion + 1 ||
    offer.name !== normalizeMerchantCatalogDraftName(input.name) ||
    offer.priceYer !== input.priceYer || offer.stockUnits !== input.stockUnits ||
    offer.published || offer.available || offer.productActive ||
    offer.variantSellable || offer.requiredAttributesValid) {
    throw new DshPublicError(502, "OPERATION_RESULT_UNKNOWN");
  }
  return value as MerchantCatalogDraftEditResult;
}
export async function updateMerchantCatalogDraft(
  origin: string, storeId: string, offerId: string, bearer: string,
  change: MerchantCatalogDraftEditChange, signal?: AbortSignal,
): Promise<MerchantCatalogDraftEditResult> {
  if (!isPublicId(storeId) || !isPublicId(offerId) || !validMerchantCatalogDraftEdit(change)) {
    throw new DshPublicError(400, "INVALID_STORE_DRAFT");
  }
  const path = dshOperations.updateCurrentMerchantCatalogDraft.path
    .replace("{storeID}", storeId).replace("{offerID}", offerId);
  const body = await privateOwnerRequest(origin, path, bearer, "PATCH", change, signal);
  return parseMerchantCatalogDraftEditResult(body, storeId, offerId, change);
}

export type MerchantInventorySummary = Readonly<{
  actorId: string;
  storeId: string;
  totalOffers: number;
  publishedOffers: number;
  availableOffers: number;
  unavailableOffers: number;
  stockoutOffers: number;
}>;

export function parseMerchantInventorySummary(
  payload: unknown, actorId: string, storeId: string,
): MerchantInventorySummary {
  const value = object(payload);
  const counts = ["totalOffers", "publishedOffers", "availableOffers", "unavailableOffers", "stockoutOffers"];
  if (!value || !exactKeys(value, ["actorId", "storeId", ...counts]) ||
    !isIdentityActorId(actorId) || !isPublicId(storeId) ||
    value.actorId !== actorId || value.storeId !== storeId ||
    !counts.every(name => typeof value[name] === "number" &&
      Number.isSafeInteger(value[name]) && (value[name] as number) >= 0)) {
    throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  }
  const summary = value as MerchantInventorySummary;
  if (summary.publishedOffers > summary.totalOffers ||
    summary.availableOffers > summary.publishedOffers ||
    summary.unavailableOffers !== summary.publishedOffers - summary.availableOffers ||
    summary.stockoutOffers > summary.unavailableOffers) {
    throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  }
  return summary;
}

export async function readMerchantInventorySummary(
  origin: string, storeId: string, actorId: string, bearer: string, signal?: AbortSignal,
): Promise<MerchantInventorySummary> {
  if (!isPublicId(storeId) || !isIdentityActorId(actorId)) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  const path = dshOperations.readCurrentMerchantInventorySummary.path.replace("{storeID}", storeId);
  return parseMerchantInventorySummary(
    await privateOwnerRequest(origin, path, bearer, "GET", undefined, signal), actorId, storeId);
}

/** Recorded draft edits only: never a published price or stock movement history. */
export type MerchantCatalogDraftHistoryEntry = Readonly<{
  version: number;
  previousPriceYer: string;
  priceYer: string;
  previousStockUnits: number;
  stockUnits: number;
  committedAt: string;
}>;
export type MerchantCatalogDraftHistoryPage = Readonly<{
  actorId: string;
  storeId: string;
  offerId: string;
  entries: MerchantCatalogDraftHistoryEntry[];
  nextBeforeVersion?: string;
}>;

function validHistoryVersion(value: unknown): value is string {
  return typeof value === "string" && /^[1-9][0-9]{0,15}$/.test(value) &&
    BigInt(value) <= BigInt(Number.MAX_SAFE_INTEGER);
}
function validHistoryMoney(value: unknown, positive: boolean): boolean {
  return typeof value === "string" && money.test(value) && BigInt(value) <= 9223372036854775807n &&
    (!positive || value !== "0");
}
function validHistoryStock(value: unknown): boolean {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 2147483647;
}
function validHistoryTime(value: unknown): boolean {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(value)) return false;
  const stamp = Date.parse(value);
  return Number.isFinite(stamp) && new Date(stamp).toISOString().slice(0, 19) === value.slice(0, 19);
}
function validHistoryEntry(value: unknown): value is MerchantCatalogDraftHistoryEntry {
  const v = object(value);
  return !!v && exactKeys(v, ["version", "previousPriceYer", "priceYer", "previousStockUnits", "stockUnits", "committedAt"]) &&
    typeof v.version === "number" && Number.isSafeInteger(v.version) && v.version >= 2 &&
    validHistoryMoney(v.previousPriceYer, false) && validHistoryMoney(v.priceYer, true) &&
    validHistoryStock(v.previousStockUnits) && validHistoryStock(v.stockUnits) && validHistoryTime(v.committedAt);
}
function validHistoryScope(actorId: string, storeId: string, offerId: string, limit: number, beforeVersion?: string): boolean {
  return isIdentityActorId(actorId) && isPublicId(storeId) &&
    isPublicId(offerId) && Number.isInteger(limit) && limit >= 1 && limit <= 50 &&
    (beforeVersion === undefined || validHistoryVersion(beforeVersion));
}
export function parseMerchantCatalogDraftHistory(
  payload: unknown, actorId: string, storeId: string, offerId: string, limit = 20, beforeVersion?: string,
): MerchantCatalogDraftHistoryPage {
  const v = object(payload);
  const entries = v?.entries;
  if (!validHistoryScope(actorId, storeId, offerId, limit, beforeVersion) || !v ||
    !exactKeys(v, v.nextBeforeVersion === undefined ? ["actorId", "storeId", "offerId", "entries"] :
      ["actorId", "storeId", "offerId", "entries", "nextBeforeVersion"]) ||
    v.actorId !== actorId || v.storeId !== storeId || v.offerId !== offerId ||
    !Array.isArray(entries) || entries.length > limit || !entries.every(validHistoryEntry) ||
    entries.some((entry, i) => (beforeVersion !== undefined && entry.version >= Number(beforeVersion)) ||
      (i > 0 && entry.version >= (entries[i - 1]?.version ?? 0))) ||
    (v.nextBeforeVersion !== undefined && (!validHistoryVersion(v.nextBeforeVersion) || entries.length !== limit ||
      v.nextBeforeVersion !== String(entries.at(-1)?.version)))) {
    throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  }
  return v as MerchantCatalogDraftHistoryPage;
}
export async function readMerchantCatalogDraftHistory(
  origin: string, storeId: string, offerId: string, actorId: string, bearer: string,
  options: { limit?: number; beforeVersion?: string; signal?: AbortSignal } = {},
): Promise<MerchantCatalogDraftHistoryPage> {
  const limit = options.limit ?? 20;
  const before = options.beforeVersion;
  if (!validHistoryScope(actorId, storeId, offerId, limit, before)) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  const path = dshOperations.readCurrentMerchantCatalogDraftHistory.path.replace("{storeID}", storeId).replace("{offerID}", offerId);
  const query = new URLSearchParams({ limit: String(limit) });
  if (before !== undefined) query.set("beforeVersion", before);
  const payload = await privateOwnerRequest(origin, path + "?" + query.toString(), bearer, "GET", undefined, options.signal);
  return parseMerchantCatalogDraftHistory(payload, actorId, storeId, offerId, limit, before);
}
