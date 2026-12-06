import { captureJsonArray, captureJsonRecord, exactJsonKeys } from "@bthwani/http-json";
import { type BrowserIdentitySession, isIdentityActorId } from "@bthwani/identity";
import { catalogText } from "./catalog-admission.ts";
import { dshOperations } from "./generated/dsh-operations.ts";
/** Private DSH catalog projection. A Merchant role is not a Store grant. */
import { DshPublicError } from "./owner-error.ts";
import { createBrowserDshAccess, privateOwnerRequest } from "./private-owner-request.ts";
import { isDshOperationId, isDshSafeVersionCursor, isPublicId } from "./wire-values.ts";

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
  draftEditable: boolean;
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

// The private projection retains legacy Product/Variant text identities, not
// just new ASCII PublicIds. OpenAPI bounds Unicode characters; PostgreSQL
// UTF-8 text cannot contain NUL or an unpaired surrogate. Do not trim or
// normalize identities or impose the stricter new-catalog authoring rules.
function projectionText(value: unknown, maximum: number): value is string {
  return typeof value === "string" && value.length > 0 &&
    value.length <= maximum * 2 && [...value].length <= maximum &&
    !value.includes("\u0000") && !/\p{Cs}/u.test(value);
}

function parseOffer(value: unknown, storeId: string): MerchantCatalogOffer | undefined {
  const v = captureJsonRecord(value);
  if (!v || !isPublicId(storeId) || !exactJsonKeys(v, [
    "id", "storeId", "productId", "name", "variantId", "priceYer", "stockUnits", "draftVersion", "draftEditable",
    "productActive", "variantSellable", "requiredAttributesValid", "published", "available",
    ...(v.productScope === undefined ? [] : ["productScope"]),
  ])) return;
  if (!isPublicId(v.id) || v.storeId !== storeId ||
    (v.productScope !== undefined && v.productScope !== "SHARED" && v.productScope !== "STORE_SCOPED") ||
    !projectionText(v.productId, 128) || !projectionText(v.variantId, 128) ||
    !projectionText(v.name, 160) || normalizeMerchantCatalogDraftName(v.name).length === 0 ||
    typeof v.priceYer !== "string" || !money.test(v.priceYer) || BigInt(v.priceYer) > 9223372036854775807n ||
    typeof v.stockUnits !== "number" || !Number.isInteger(v.stockUnits) || v.stockUnits < 0 || v.stockUnits > 2147483647 ||
    typeof v.draftVersion !== "number" || !Number.isSafeInteger(v.draftVersion) || v.draftVersion < 1 ||
    !["draftEditable", "productActive", "variantSellable", "requiredAttributesValid", "published", "available"]
      .every(k => typeof v[k] === "boolean")) return;
  return { ...v } as MerchantCatalogOffer;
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

type CatalogPageOptions<Status extends string = MerchantCatalogStatus> = {
  cursor?: string;
  limit?: number;
  query?: string;
  status?: Status;
};

const defaultCatalogPageSize = 20;
const maxCatalogPageSize = 50;
// The full bounded projection can exceed the generic private response limit:
// 50 rows, each with 160 Unicode name scalars and two bounded identifiers.
const catalogPageByteLimit = 256 * 1024;

export function validMerchantCatalogSearch(query: string): boolean {
  return typeof query === "string" && Array.from(query).length <= 80 && !query.includes("\u0000") && !/[\uD800-\uDFFF]/u.test(query);
}

function validCatalogPageScope<Status extends string>(actorId: string, storeId: string, options: CatalogPageOptions<Status>,
  validStatus: (value: unknown) => value is Status): boolean {
  return isIdentityActorId(actorId) && isPublicId(storeId) &&
    (options.query === undefined || validMerchantCatalogSearch(options.query)) &&
    (options.status === undefined || validStatus(options.status)) &&
    (options.cursor === undefined || isPublicId(options.cursor)) &&
    (options.limit === undefined || (Number.isInteger(options.limit) && options.limit >= 1 && options.limit <= maxCatalogPageSize));
}

type CatalogRequestOptions<Status extends string = MerchantCatalogStatus> = CatalogPageOptions<Status> & { signal?: AbortSignal };

function captureCatalogPageOptions<Status extends string>(actorId: string, storeId: string, options: unknown,
  validStatus: (value: unknown) => value is Status): Readonly<CatalogRequestOptions<Status>> | undefined {
  const fields = captureJsonRecord(options);
  if (!fields || Object.keys(fields).some(key => !["cursor", "limit", "query", "status", "signal"].includes(key))) return;
  const captured = { ...fields } as CatalogRequestOptions<Status>;
  return validCatalogPageScope(actorId, storeId, captured, validStatus) ? Object.freeze(captured) : undefined;
}

export function prepareMerchantCatalogPage(actorId: string, storeId: string, options: CatalogRequestOptions = {}): Readonly<CatalogRequestOptions> {
  const captured = captureCatalogPageOptions(actorId, storeId, options, validMerchantCatalogStatus);
  if (!captured) throw new DshPublicError(400, "INVALID_REQUEST");
  return captured;
}

function parseCatalogPage<T>(
  payload: unknown, actorId: string, storeId: string, captured: Readonly<CatalogRequestOptions<string>> | undefined,
  admit: (raw: unknown) => { item: T; key: string } | undefined,
): Readonly<{ actorId: string; storeId: string; items: T[]; nextCursor?: string }> {
  const value = captureJsonRecord(payload);
  if (!captured || !value ||
    !exactJsonKeys(value, Object.hasOwn(value, "nextCursor") ? ["actorId", "storeId", "items", "nextCursor"] :
      ["actorId", "storeId", "items"]) ||
    value.actorId !== actorId || value.storeId !== storeId) {
    throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  }
  const limit = captured.limit ?? defaultCatalogPageSize;
  const rows = captureJsonArray(value.items, limit);
  if (!rows) throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  const items: T[] = [];
  let last = captured.cursor ?? "";
  for (const row of rows) {
    const entry = admit(row);
    if (!entry || entry.key <= last) throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
    last = entry.key;
    items.push(entry.item);
  }
  if (!Object.hasOwn(value, "nextCursor")) return { actorId, storeId, items };
  if (items.length !== limit || value.nextCursor !== last) throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  return { actorId, storeId, items, nextCursor: last };
}

export function parseMerchantCatalogPage(
  payload: unknown, actorId: string, storeId: string, options: CatalogPageOptions = {},
): MerchantCatalogPage {
  const captured = captureCatalogPageOptions(actorId, storeId, options, validMerchantCatalogStatus);
  return parseCatalogPage(payload, actorId, storeId, captured, raw => {
    const item = parseOffer(raw, storeId);
    if (!item || (captured?.status !== undefined && !matchesStatus(item, captured.status))) return;
    return { item, key: item.id };
  });
}

function catalogPagePath(template: string, storeId: string, captured: Readonly<CatalogRequestOptions<string>>): string {
  const path = template.replace("{storeID}", storeId);
  const params = new URLSearchParams();
  if (captured.limit !== undefined) params.set("limit", String(captured.limit));
  if (captured.cursor !== undefined) params.set("cursor", captured.cursor);
  if (captured.query !== undefined) params.set("q", captured.query);
  if (captured.status !== undefined) params.set("status", captured.status);
  return path + (params.size ? "?" + params.toString() : "");
}

export async function listMerchantCatalog(
  origin: string, storeId: string, actorId: string, bearer: string,
  options: CatalogRequestOptions = {},
): Promise<MerchantCatalogPage> {
  const captured = prepareMerchantCatalogPage(actorId, storeId, options);
  const body = await privateOwnerRequest(origin, catalogPagePath(dshOperations.listCurrentMerchantStoreCatalog.path, storeId, captured),
    bearer, "GET", undefined, captured.signal, [200], catalogPageByteLimit);
  return parseMerchantCatalogPage(body, actorId, storeId, captured);
}

export type MerchantSharedCatalogVariant = Readonly<{ productId: string; variantId: string; name: string; offerId: string | null }>;
export type MerchantSharedCatalogPage = Readonly<{ actorId: string; storeId: string; items: MerchantSharedCatalogVariant[]; nextCursor?: string }>;
type MerchantSharedCatalogStatus = "offered" | "not-offered";
type SharedCatalogOptions = CatalogRequestOptions<MerchantSharedCatalogStatus>;

function validSharedCatalogStatus(value: unknown): value is MerchantSharedCatalogStatus {
  return value === "offered" || value === "not-offered";
}
export function prepareMerchantSharedCatalogPage(actorId: string, storeId: string, options: SharedCatalogOptions = {}): Readonly<SharedCatalogOptions> {
  const captured = captureCatalogPageOptions(actorId, storeId, options, validSharedCatalogStatus);
  if (!captured) throw new DshPublicError(400, "INVALID_REQUEST");
  return captured;
}

export function parseMerchantSharedCatalogPage(payload: unknown, actorId: string, storeId: string, options: SharedCatalogOptions = {}): MerchantSharedCatalogPage {
  const captured = captureCatalogPageOptions(actorId, storeId, options, validSharedCatalogStatus);
  const offers = new Set<string>();
  return parseCatalogPage(payload, actorId, storeId, captured, raw => {
    const row = captureJsonRecord(raw);
    if (!row || !exactJsonKeys(row, ["productId", "variantId", "name", "offerId"]) ||
      !isPublicId(row.productId) || !isPublicId(row.variantId) || !catalogText(row.name, 160) ||
      (row.offerId !== null && (!isPublicId(row.offerId) || offers.has(row.offerId))) ||
      (captured?.status === "offered" && row.offerId === null) ||
      (captured?.status === "not-offered" && row.offerId !== null)) return;
    if (row.offerId !== null) offers.add(row.offerId);
    return { item: { productId: row.productId, variantId: row.variantId, name: row.name, offerId: row.offerId }, key: row.variantId };
  });
}

export async function listMerchantSharedVariants(origin: string, storeId: string, actorId: string, bearer: string, options: SharedCatalogOptions = {}): Promise<MerchantSharedCatalogPage> {
  const captured = prepareMerchantSharedCatalogPage(actorId, storeId, options);
  const body = await privateOwnerRequest(origin, catalogPagePath(dshOperations.listCurrentMerchantSharedVariants.path, storeId, captured),
    bearer, "GET", undefined, captured.signal, [200], catalogPageByteLimit);
  return parseMerchantSharedCatalogPage(body, actorId, storeId, captured);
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

export function normalizeMerchantCatalogDraftName(name: string): string {
  // The DSH draft writer uses Go strings.TrimSpace, which uses Unicode White_Space.
  return name.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
}

function draftFields(value: Record<string, unknown>): MerchantCatalogDraftChange | undefined {
  const { operationId, name, priceYer, stockUnits } = value;
  if (typeof name !== "string" || typeof operationId !== "string") return;
  const normalized = normalizeMerchantCatalogDraftName(name);
  if (!isDshOperationId(operationId) || normalized.length === 0 || [...normalized].length > 160 ||
    /[\p{Cc}\p{Cs}]/u.test(normalized) ||
    typeof priceYer !== "string" || !/^[1-9][0-9]{0,18}$/.test(priceYer) ||
    BigInt(priceYer) > 9223372036854775807n ||
    typeof stockUnits !== "number" || !Number.isInteger(stockUnits) ||
    stockUnits < 0 || stockUnits > 2147483647) return;
  return { operationId, name, priceYer, stockUnits };
}
const draftKeys = ["operationId", "name", "priceYer", "stockUnits"];
function captureDraft(input: unknown): MerchantCatalogDraftChange | undefined {
  const value = captureJsonRecord(input);
  return value && exactJsonKeys(value, draftKeys) ? draftFields(value) : undefined;
}
export function prepareMerchantCatalogDraft(input: MerchantCatalogDraftChange): MerchantCatalogDraftChange {
  const captured = captureDraft(input);
  if (!captured) throw new DshPublicError(400, "INVALID_STORE_DRAFT");
  return Object.freeze(captured);
}
export function validMerchantCatalogDraft(input: MerchantCatalogDraftChange): boolean {
  return captureDraft(input) !== undefined;
}
export function parseMerchantCatalogDraftResult(
  payload: unknown, storeId: string, input: MerchantCatalogDraftChange,
): MerchantCatalogDraftResult {
  const value = captureJsonRecord(payload);
  const offer = parseOffer(value?.offer, storeId);
  if (!value || !exactJsonKeys(value, ["offer", "replay"]) || typeof value.replay !== "boolean" || !offer) {
    throw new DshPublicError(502, "OPERATION_RESULT_UNKNOWN");
  }
  const command = captureDraft(input);
  if (!command || offer.productScope === "SHARED" || offer.name !== normalizeMerchantCatalogDraftName(command.name) ||
    offer.priceYer !== command.priceYer || offer.stockUnits !== command.stockUnits ||
    offer.draftVersion !== 1 || !offer.draftEditable || offer.published || offer.available || offer.productActive ||
    offer.variantSellable || offer.requiredAttributesValid) {
    throw new DshPublicError(502, "OPERATION_RESULT_UNKNOWN");
  }
  return { offer, replay: value.replay };
}
export async function createMerchantCatalogDraft(
  origin: string, storeId: string, bearer: string, change: MerchantCatalogDraftChange,
  signal?: AbortSignal,
): Promise<MerchantCatalogDraftResult> {
  if (!isPublicId(storeId)) throw new DshPublicError(400, "INVALID_STORE_DRAFT");
  const command = prepareMerchantCatalogDraft(change);
  const path = dshOperations.createCurrentMerchantCatalogDraft.path.replace("{storeID}", storeId);
  const body = await privateOwnerRequest(origin, path, bearer, "POST", command, signal, [200, 201]);
  return parseMerchantCatalogDraftResult(body, storeId, command);
}

export type MerchantCatalogDraftEditChange = Readonly<MerchantCatalogDraftChange & {
  expectedVersion: number;
}>;
export type MerchantCatalogDraftEditResult = MerchantCatalogDraftResult;

function captureDraftEdit(input: unknown): MerchantCatalogDraftEditChange | undefined {
  const value = captureJsonRecord(input);
  if (!value || !exactJsonKeys(value, [...draftKeys, "expectedVersion"])) return;
  const command = draftFields(value);
  const { expectedVersion } = value;
  if (!command || typeof expectedVersion !== "number" || !Number.isSafeInteger(expectedVersion) ||
    expectedVersion < 1 || expectedVersion >= Number.MAX_SAFE_INTEGER) return;
  return { ...command, expectedVersion };
}
export function prepareMerchantCatalogDraftEdit(input: MerchantCatalogDraftEditChange): MerchantCatalogDraftEditChange {
  const captured = captureDraftEdit(input);
  if (!captured) throw new DshPublicError(400, "INVALID_STORE_DRAFT");
  return Object.freeze(captured);
}
export function validMerchantCatalogDraftEdit(input: MerchantCatalogDraftEditChange): boolean {
  return captureDraftEdit(input) !== undefined;
}
export function parseMerchantCatalogDraftEditResult(
  payload: unknown, storeId: string, offerId: string,
  input: MerchantCatalogDraftEditChange,
): MerchantCatalogDraftEditResult {
  const value = captureJsonRecord(payload);
  const offer = parseOffer(value?.offer, storeId);
  if (!value || !exactJsonKeys(value, ["offer", "replay"]) || typeof value.replay !== "boolean" || !offer) {
    throw new DshPublicError(502, "OPERATION_RESULT_UNKNOWN");
  }
  const command = captureDraftEdit(input);
  if (!command || offer.productScope === "SHARED" || offer.id !== offerId ||
    offer.draftVersion !== command.expectedVersion + 1 ||
    offer.draftEditable !== (offer.draftVersion < Number.MAX_SAFE_INTEGER) ||
    offer.name !== normalizeMerchantCatalogDraftName(command.name) ||
    offer.priceYer !== command.priceYer || offer.stockUnits !== command.stockUnits ||
    offer.published || offer.available || offer.productActive ||
    offer.variantSellable || offer.requiredAttributesValid) {
    throw new DshPublicError(502, "OPERATION_RESULT_UNKNOWN");
  }
  return { offer, replay: value.replay };
}
export async function updateMerchantCatalogDraft(
  origin: string, storeId: string, offerId: string, bearer: string,
  change: MerchantCatalogDraftEditChange, signal?: AbortSignal,
): Promise<MerchantCatalogDraftEditResult> {
  if (!isPublicId(storeId) || !isPublicId(offerId)) throw new DshPublicError(400, "INVALID_STORE_DRAFT");
  const command = prepareMerchantCatalogDraftEdit(change);
  const path = dshOperations.updateCurrentMerchantCatalogDraft.path
    .replace("{storeID}", storeId).replace("{offerID}", offerId);
  const body = await privateOwnerRequest(origin, path, bearer, "PATCH", command, signal);
  return parseMerchantCatalogDraftEditResult(body, storeId, offerId, command);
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
  const value = captureJsonRecord(payload);
  const counts = ["totalOffers", "publishedOffers", "availableOffers", "unavailableOffers", "stockoutOffers"];
  if (!value || !exactJsonKeys(value, ["actorId", "storeId", ...counts]) ||
    !isIdentityActorId(actorId) || !isPublicId(storeId) ||
    value.actorId !== actorId || value.storeId !== storeId ||
    !counts.every(name => typeof value[name] === "number" &&
      Number.isSafeInteger(value[name]) && (value[name] as number) >= 0)) {
    throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  }
  const summary = { ...value } as MerchantInventorySummary;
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
function parseHistoryEntry(value: unknown): MerchantCatalogDraftHistoryEntry | undefined {
  const v = captureJsonRecord(value);
  if (!v || !exactJsonKeys(v, ["version", "previousPriceYer", "priceYer", "previousStockUnits", "stockUnits", "committedAt"]) ||
    typeof v.version !== "number" || !Number.isSafeInteger(v.version) || v.version < 2 ||
    !validHistoryMoney(v.previousPriceYer, false) || !validHistoryMoney(v.priceYer, true) ||
    !validHistoryStock(v.previousStockUnits) || !validHistoryStock(v.stockUnits) || !validHistoryTime(v.committedAt)) return;
  return { ...v } as MerchantCatalogDraftHistoryEntry;
}
function validHistoryScope(actorId: string, storeId: string, offerId: string, limit: number, beforeVersion?: string): boolean {
  return isIdentityActorId(actorId) && isPublicId(storeId) &&
    isPublicId(offerId) && Number.isInteger(limit) && limit >= 1 && limit <= 50 &&
    (beforeVersion === undefined || isDshSafeVersionCursor(beforeVersion));
}
export function parseMerchantCatalogDraftHistory(
  payload: unknown, actorId: string, storeId: string, offerId: string, limit = 20, beforeVersion?: string,
): MerchantCatalogDraftHistoryPage {
  const v = captureJsonRecord(payload);
  if (!validHistoryScope(actorId, storeId, offerId, limit, beforeVersion) || !v ||
    !exactJsonKeys(v, Object.hasOwn(v, "nextBeforeVersion") ? ["actorId", "storeId", "offerId", "entries", "nextBeforeVersion"] :
      ["actorId", "storeId", "offerId", "entries"]) ||
    v.actorId !== actorId || v.storeId !== storeId || v.offerId !== offerId) {
    throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  }
  const rows = captureJsonArray(v.entries, limit);
  if (!rows) throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  const entries: MerchantCatalogDraftHistoryEntry[] = [];
  let previous = beforeVersion === undefined ? Infinity : Number(beforeVersion);
  for (const row of rows) {
    const entry = parseHistoryEntry(row);
    if (!entry || entry.version >= previous) throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
    entries.push(entry);
    previous = entry.version;
  }
  if (!Object.hasOwn(v, "nextBeforeVersion")) return { actorId, storeId, offerId, entries };
  if (!isDshSafeVersionCursor(v.nextBeforeVersion) || entries.length !== limit || v.nextBeforeVersion !== String(previous)) {
    throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  }
  return { actorId, storeId, offerId, entries, nextBeforeVersion: v.nextBeforeVersion };
}
export async function readMerchantCatalogDraftHistory(
  origin: string, storeId: string, offerId: string, actorId: string, bearer: string,
  options: { limit?: number; beforeVersion?: string; signal?: AbortSignal } = {},
): Promise<MerchantCatalogDraftHistoryPage> {
  const fields = captureJsonRecord(options);
  if (!fields || Object.keys(fields).some(key => !["limit", "beforeVersion", "signal"].includes(key))) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  const captured = fields as typeof options;
  const limit = captured.limit ?? 20;
  const before = captured.beforeVersion;
  if (!validHistoryScope(actorId, storeId, offerId, limit, before)) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  const path = dshOperations.readCurrentMerchantCatalogDraftHistory.path.replace("{storeID}", storeId).replace("{offerID}", offerId);
  const query = new URLSearchParams({ limit: String(limit) });
  if (before !== undefined) query.set("beforeVersion", before);
  const payload = await privateOwnerRequest(origin, path + "?" + query.toString(), bearer, "GET", undefined, captured.signal);
  return parseMerchantCatalogDraftHistory(payload, actorId, storeId, offerId, limit, before);
}

export type MerchantSharedOfferChange = MerchantCatalogDraftChange & Readonly<{ variantId: string }>;

function captureSharedOffer(input: unknown): MerchantSharedOfferChange | undefined {
  const value = captureJsonRecord(input);
  if (!value || !exactJsonKeys(value, [...draftKeys, "variantId"]) ||
    !isPublicId(value.variantId) || !catalogText(value.name, 160)) return;
  const draft = draftFields(value);
  if (!draft) return;
  return { ...draft, variantId: value.variantId };
}

export function prepareMerchantSharedOffer(input: MerchantSharedOfferChange): MerchantSharedOfferChange {
  const command = captureSharedOffer(input);
  if (!command) throw new DshPublicError(400, "INVALID_STORE_DRAFT");
  return Object.freeze(command);
}

export function parseMerchantSharedOfferResult(payload: unknown, storeId: string, input: MerchantSharedOfferChange): MerchantCatalogDraftResult {
  const value = captureJsonRecord(payload);
  const command = captureSharedOffer(input);
  const offer = parseOffer(value?.offer, storeId);
  if (!command || !value || !exactJsonKeys(value, ["offer", "replay"]) || typeof value.replay !== "boolean" ||
    !offer || offer.productScope !== "SHARED" || !isPublicId(offer.productId) || offer.variantId !== command.variantId ||
    offer.name !== command.name || offer.priceYer !== command.priceYer || offer.stockUnits !== command.stockUnits ||
    offer.draftVersion !== 1 || offer.draftEditable || offer.published || offer.available ||
    !offer.productActive || !offer.variantSellable || !offer.requiredAttributesValid) {
    throw new DshPublicError(502, "OPERATION_RESULT_UNKNOWN");
  }
  return { offer, replay: value.replay };
}

export async function attachMerchantSharedVariant(origin: string, storeId: string, bearer: string, change: MerchantSharedOfferChange, signal?: AbortSignal): Promise<MerchantCatalogDraftResult> {
  if (!isPublicId(storeId)) throw new DshPublicError(400, "INVALID_STORE_DRAFT");
  const command = prepareMerchantSharedOffer(change);
  const path = dshOperations.attachCurrentMerchantSharedVariant.path.replace("{storeID}", storeId);
  const body = await privateOwnerRequest(origin, path, bearer, "POST", command, signal, [200, 201]);
  return parseMerchantSharedOfferResult(body, storeId, command);
}

export function createBrowserMerchantCatalog(identityOrigin: string, origin: string, session: BrowserIdentitySession) {
  const { execute, session: admitted } = createBrowserDshAccess(identityOrigin, origin, session, ["merchant"]);
  const actorId = admitted.actorId;
  function storePath(operation: keyof typeof dshOperations, storeId: string) {
    if (!isPublicId(storeId)) throw new DshPublicError(400,"INVALID_REQUEST");
    return dshOperations[operation].path.replace("{storeID}",storeId);
  }
  function offerPath(operation: keyof typeof dshOperations, storeId: string, offerId: string) {
    if (!isPublicId(offerId)) throw new DshPublicError(400,"INVALID_REQUEST");
    return storePath(operation,storeId).replace("{offerID}",offerId);
  }
  return {
    list(storeId: string, signal: AbortSignal, options: CatalogRequestOptions = {}) {
      const id = "listCurrentMerchantStoreCatalog", captured = prepareMerchantCatalogPage(actorId,storeId,options);
      return execute(signal,id,catalogPagePath(dshOperations[id].path,storeId,captured),undefined,
        value=>parseMerchantCatalogPage(value,actorId,storeId,captured),catalogPageByteLimit);
    },
    shared(storeId: string, signal: AbortSignal, options: SharedCatalogOptions = {}) {
      const id = "listCurrentMerchantSharedVariants", captured = prepareMerchantSharedCatalogPage(actorId,storeId,options);
      return execute(signal,id,catalogPagePath(dshOperations[id].path,storeId,captured),undefined,
        value=>parseMerchantSharedCatalogPage(value,actorId,storeId,captured),catalogPageByteLimit);
    },
    create(storeId: string, change: MerchantCatalogDraftChange, signal: AbortSignal) {
      const id = "createCurrentMerchantCatalogDraft", command=prepareMerchantCatalogDraft(change);
      return execute(signal,id,storePath(id,storeId),command,value=>parseMerchantCatalogDraftResult(value,storeId,command));
    },
    attach(storeId: string, change: MerchantSharedOfferChange, signal: AbortSignal) {
      const id = "attachCurrentMerchantSharedVariant", command=prepareMerchantSharedOffer(change);
      return execute(signal,id,storePath(id,storeId),command,value=>parseMerchantSharedOfferResult(value,storeId,command));
    },
    edit(storeId: string, offerId: string, change: MerchantCatalogDraftEditChange, signal: AbortSignal) {
      const id = "updateCurrentMerchantCatalogDraft", command=prepareMerchantCatalogDraftEdit(change);
      return execute(signal,id,offerPath(id,storeId,offerId),command,value=>parseMerchantCatalogDraftEditResult(value,storeId,offerId,command));
    },
    inventory(storeId: string, signal: AbortSignal) {
      const id = "readCurrentMerchantInventorySummary";
      return execute(signal,id,storePath(id,storeId),undefined,value=>parseMerchantInventorySummary(value,actorId,storeId));
    },
    history(storeId: string, offerId: string, signal: AbortSignal, before?: string) {
      const id="readCurrentMerchantCatalogDraftHistory",limit=20;
      if (!validHistoryScope(actorId,storeId,offerId,limit,before)) throw new DshPublicError(400,"INVALID_REQUEST");
      const query=new URLSearchParams({limit:String(limit)});
      if(before!==undefined)query.set("beforeVersion",before);
      return execute(signal,id,offerPath(id,storeId,offerId)+"?"+query.toString(),undefined,
        value=>parseMerchantCatalogDraftHistory(value,actorId,storeId,offerId,limit,before));
    },
  };
}
