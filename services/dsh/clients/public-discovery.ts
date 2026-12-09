import { captureJsonArray, captureJsonRecord } from "@bthwani/http-json";
import { dshOperations } from "./generated/dsh-operations.ts";
/**
 * Contract-bound DSH public discovery reads. No Store, price or financial writers.
 * Public wire format: paths/stores.yaml and paths/offers.yaml in the DSH OpenAPI owner.
 */
import { configuredOrigin, endpoint } from "./owner-endpoint.ts";
import { DshPublicError } from "./owner-error.ts";
import { consumeOwnerResponse, fetchOwnerHeaders, readBoundedOwnerJSON } from "./owner-response.ts";
import { isDshInt64Yer, isDshOpaqueCursor, isPublicId, trimOwnerWhitespace } from "./wire-values.ts";

const orderabilityStates = ["OPEN_FOR_ORDERS", "CLOSED_BY_SCHEDULE", "PAUSED", "OPERATIONALLY_UNAVAILABLE"] as const;
export interface PublicVertical {
  readonly id: string;
  readonly storeCount: number;
}
export interface PublicStore {
  readonly id: string;
  readonly name: string;
  readonly cityId: string;
  readonly verticalId: string;
  readonly orderabilityStatus: (typeof orderabilityStates)[number];
  readonly orderingAvailable: false;
}
export type PublicStoreDetail = PublicStore & { readonly description?: string };
export interface PublicOffer {
  readonly id: string;
  readonly storeId: string;
  readonly name: string;
  readonly variantId: string;
  readonly priceYer: number | string;
  readonly available: true;
}
export interface MarketplaceOffer {
  readonly offer: PublicOffer;
  readonly storeName: string;
  readonly cityId: string;
  readonly verticalId: string;
}
export interface PublicOfferEstimate {
  readonly storeId: string;
  readonly offerId: string;
  readonly variantId: string;
  readonly quantity: number;
  readonly unitYer: string;
  readonly subtotalYer: string;
}
export interface PublicPage<T> {
  readonly items: readonly T[];
  readonly nextCursor?: string;
  readonly revision: number;
}

// Admission of a continuation is atomic: never mix revisions or repeated IDs.
export function mergePublicPage<T>(
  items: readonly T[],
  revision: number | undefined,
  cursor: string | undefined,
  page: Readonly<{ items: readonly T[]; revision?: number | undefined; nextCursor?: string | undefined }>,
  key: (item: T) => string,
  consumedCursors?: ReadonlySet<string>,
): readonly T[] | null {
  if (cursor !== undefined && (revision === undefined || page.revision !== revision || page.nextCursor === cursor ||
      (page.nextCursor !== undefined && consumedCursors?.has(page.nextCursor)))) return null;
  if (page.nextCursor !== undefined && page.revision === undefined) return null;
  const seen = new Set(items.map(key));
  for (const item of page.items) {
    const id = key(item);
    if (seen.has(id)) return null;
    seen.add(id);
  }
  return Object.freeze([...items, ...page.items]);
}

type Paging = { cursor?: string; limit?: number; signal?: AbortSignal };
type SearchPaging = Paging & { query?: string };

const maxSafePriceYer = BigInt(Number.MAX_SAFE_INTEGER);


function invalidReceipt(): DshPublicError {
  return new DshPublicError(502, "OWNER_RESPONSE_INVALID");
}
function assertCurrent(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DshPublicError(0, "OWNER_RESPONSE_STALE");
}
/** Stable public Customer route, not publication or checkout authority. */
export function publicStorefrontPath(storeId: unknown): string | null {
  return isPublicId(storeId) ? `/storefront/${storeId}` : null;
}

/** Build a share destination only from the configured Customer origin. */
export function publicStorefrontUrl(storeId: unknown, origin?: unknown): string | null {
  const pathname = publicStorefrontPath(storeId);
  if (pathname === null) return null;
  try {
    return new URL(pathname, configuredOrigin(origin, "storefront")).href;
  } catch {
    return null;
  }
}
/** A public Offer link contains only owner identifiers, never a quote or private context. */
export function publicStorefrontOfferUrl(storeId: unknown, offerId: unknown, origin?: unknown): string | null {
  if (!isPublicId(offerId)) return null;
  const storefront = publicStorefrontUrl(storeId, origin);
  if (!storefront) return null;
  const url = new URL(storefront);
  url.searchParams.set("offer", offerId);
  return url.href;
}
// Public owner text is bounded in Unicode scalars, not UTF-16 units.
// PostgreSQL UTF-8 text cannot contain NUL or isolated surrogate halves.
// Apply the same representation boundary to queries and projected names.
function validPublicText(value: unknown, maximum: number): value is string {
  if (typeof value !== "string" || value.length > maximum * 2) return false;
  let count = 0;
  for (const scalar of value) {
    const code = scalar.charCodeAt(0);
    if (++count > maximum || code === 0 ||
      (scalar.length === 1 && code >= 0xd800 && code <= 0xdfff)) return false;
  }
  return true;
}
// Shared public search representation. Native HTML uses the same scalar domain.
export const publicSearchScalarLimit = 80;
export const publicSearchInputPattern = String.raw`[^\u0000\uD800-\uDFFF]{0,${publicSearchScalarLimit}}`;

export function normalizePublicSearch(value: unknown): string | null {
  return validPublicText(value, publicSearchScalarLimit) ? trimOwnerWhitespace(value) : null;
}

function isPublicName(value: unknown, maximum: number): value is string {
  // The durable name constraint uses PostgreSQL trim (ASCII space).
  // Preserve the exact original name; do not normalize a received projection.
  return validPublicText(value, maximum) && /[^ ]/.test(value);
}
function isOrderability(value: unknown): value is PublicStore["orderabilityStatus"] {
  return typeof value === "string" && orderabilityStates.some(state => state === value);
}

export function isPublicOfferPriceYer(value: unknown): value is PublicOffer["priceYer"] {
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0;
  return isDshInt64Yer(value) && BigInt(value) > maxSafePriceYer;
}

const publicResponseByteLimit = 65536;
type PublicReadKind = "page" | "marketplace-page" | "detail" | "offer" | "estimate";

// Only documented status/operation pairs can supply a body-dependent recovery
// instruction. All other failures are settled from headers without reading.
function publicRecoveryCodes(status: number, kind: PublicReadKind): readonly string[] {
  switch (status) {
    case 400: return ["INVALID_REQUEST", "INVALID_CITY", "INVALID_VERTICAL", "INVALID_SEARCH", "INVALID_CURSOR", "INVALID_LIMIT"];
    case 403: return ["ORIGIN_NOT_ALLOWED"];
    case 405: return ["METHOD_NOT_ALLOWED"];
    case 409: return kind === "page" || kind === "marketplace-page" ? ["STALE_CURSOR"] :
      kind === "estimate" ? ["INSUFFICIENT_AVAILABLE_QUANTITY"] : [];
    case 503: return ["OWNER_UNAVAILABLE"];
    default: return [];
  }
}

async function ownerRead(url: URL, kind: PublicReadKind, signal?: AbortSignal): Promise<unknown> {
  assertCurrent(signal);
  let response: Response;
  try {
    response = await fetchOwnerHeaders(url.toString(), {
      method: "GET", signal: signal ?? null, redirect: "error", credentials: "omit", cache: "no-store",
      headers: { Accept: "application/json" },
    });
  } catch {
    assertCurrent(signal);
    throw new DshPublicError(0, "OWNER_NETWORK_UNAVAILABLE");
  }
  return consumeOwnerResponse(response, async () => {
    assertCurrent(signal);
    const status = response.status;
    // A withdrawn resource cannot be restored by an error document. Discard
    // its body immediately; a stalled body must not mask current withdrawal.
    if (status === 404) throw new DshPublicError(status, "NOT_FOUND");
    if (!response.ok) {
      const codes = publicRecoveryCodes(status, kind);
      let code = "OWNER_READ_FAILED";
      if (codes.length !== 0) {
        try {
          const body = captureJsonRecord(await readBoundedOwnerJSON(response, 4096, undefined, signal, "private-json"), ["error"]);
          if (body && typeof body.error === "string" && codes.includes(body.error)) {
            code = body.error;
          }
        } catch { /* No recovery instruction from an invalid error receipt. */ }
        assertCurrent(signal);
      }
      throw new DshPublicError(status, code);
    }
    if (status !== 200) throw invalidReceipt();
    // All public projections are current owner reads, not cacheable snapshots.
    // Reuse the bounded decoder's existing exact no-store representation.
    // A marketplace page adds bounded Store display names to up to 50 Offers.
    const byteLimit = kind === "marketplace-page" ? 131072 : publicResponseByteLimit;
    let value: unknown;
    try {
      value = await readBoundedOwnerJSON(response, byteLimit, byteLimit, signal, "private-json");
    } catch {
      assertCurrent(signal);
      throw invalidReceipt();
    }
    assertCurrent(signal);
    return value;
  });
}

// Capture and admit exact owner fields once. Only the detached immutable
// projection leaves this boundary; neither presentation nor pagination can
// alter an admitted identity, price or revision.
function readStore(value: unknown): PublicStore | undefined {
  return readStoreDetail(value, false);
}
function readStoreDetail(value: unknown, includeProfile: boolean): PublicStoreDetail | undefined {
  const v = captureJsonRecord(value, ["id", "name", "cityId", "verticalId", "orderabilityStatus", "orderingAvailable"], includeProfile ? ["description"] : []);
  if (!v || !isPublicId(v.id) || !isPublicName(v.name, 120) || !isPublicId(v.cityId) ||
      !isPublicId(v.verticalId) || !isOrderability(v.orderabilityStatus) || v.orderingAvailable !== false) return undefined;
  const description = v.description;
  if (Object.hasOwn(v, "description") && !isPublicName(description, 1000)) return undefined;
  return Object.freeze({
    id: v.id, name: v.name, cityId: v.cityId, verticalId: v.verticalId,
    orderabilityStatus: v.orderabilityStatus, orderingAvailable: false,
    ...(typeof description === "string" ? { description } : {}),
  });
}
function readVertical(value: unknown): PublicVertical | undefined {
  const v = captureJsonRecord(value, ["id", "storeCount"]);
  if (!v || !isPublicId(v.id) || typeof v.storeCount !== "number" || !Number.isSafeInteger(v.storeCount) || v.storeCount < 1) return undefined;
  return Object.freeze({ id: v.id, storeCount: v.storeCount });
}
function readOffer(value: unknown): PublicOffer | undefined {
  const v = captureJsonRecord(value, ["id", "storeId", "name", "variantId", "priceYer", "available"]);
  if (!v || !isPublicId(v.id) || !isPublicId(v.storeId) || !isPublicName(v.name, 160) ||
      !isPublicId(v.variantId) || !isPublicOfferPriceYer(v.priceYer) || v.available !== true) return undefined;
  return Object.freeze({ id: v.id, storeId: v.storeId, name: v.name, variantId: v.variantId, priceYer: v.priceYer, available: true });
}
function readMarketplaceOffer(value: unknown): MarketplaceOffer | undefined {
  const v = captureJsonRecord(value, ["offer", "storeName", "cityId", "verticalId"]);
  if (!v || !isPublicName(v.storeName, 120) || !isPublicId(v.cityId) || !isPublicId(v.verticalId)) return undefined;
  const offer = readOffer(v.offer);
  return offer && Object.freeze({ offer, storeName: v.storeName, cityId: v.cityId, verticalId: v.verticalId });
}
function readPage<T>(
  value: unknown, options: Paging, admit: (v: unknown) => T | undefined,
  identity: (item: T) => string, inScope: (item: T) => boolean = () => true,
): PublicPage<T> {
  const page = captureJsonRecord(value, ["items", "revision"], ["nextCursor"]);
  const limit = options.limit ?? 20;
  const rows = captureJsonArray(page?.items, limit);
  if (!page || !rows ||
      typeof page.revision !== "number" || !Number.isSafeInteger(page.revision) || page.revision < 0) {
    throw invalidReceipt();
  }
  // The owner issues a continuation only after LIMIT + 1 proves more rows
  // in this revision. An issued cursor cannot lead to an empty same-revision
  // page or refer to revision zero (the owner rejects such cursor tokens).
  const next = page.nextCursor;
  if ((options.cursor !== undefined && (rows.length === 0 || page.revision === 0)) ||
      (next !== undefined && (!isDshOpaqueCursor(next) ||
        next === options.cursor || rows.length !== limit || page.revision === 0))) {
    throw invalidReceipt();
  }
  const items: T[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const item = admit(row);
    if (item === undefined || !inScope(item)) throw invalidReceipt();
    const id = identity(item);
    if (seen.has(id)) throw invalidReceipt();
    seen.add(id);
    items.push(item);
  }
  return Object.freeze({ items: Object.freeze(items), revision: page.revision, ...(typeof next === "string" ? { nextCursor: next } : {}) });
}

function validatePublicPaging(options: Paging): void {
  if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 50)) {
    throw new DshPublicError(400, "INVALID_LIMIT");
  }
  if (options.cursor !== undefined && (!isDshOpaqueCursor(options.cursor))) {
    throw new DshPublicError(400, "INVALID_CURSOR");
  }
}
function validateStoreId(storeId: string): void {
  if (!isPublicId(storeId)) throw new DshPublicError(400, "INVALID_STORE");
}
function validateCityId(cityId: string): void {
  if (!isPublicId(cityId)) throw new DshPublicError(400, "INVALID_CITY");
}
function validatePublicSearch(query: unknown): void {
  // Validate the raw wire value before URLSearchParams can replace invalid scalars.
  if (query !== undefined && !validPublicText(query, publicSearchScalarLimit)) {
    throw new DshPublicError(400, "INVALID_SEARCH");
  }
}
function pageParameters(url: URL, options: Paging): void {
  if (options.cursor !== undefined) url.searchParams.set("cursor", options.cursor);
  if (options.limit !== undefined) url.searchParams.set("limit", String(options.limit));
}
function searchParameter(url: URL, options: SearchPaging): void {
  if (options.query !== undefined) url.searchParams.set("q", options.query);
}

export async function listPublicCities(baseUrl: string, options: Paging = {}): Promise<PublicPage<string>> {
  const request = { ...options };
  validatePublicPaging(request);
  const url = endpoint(baseUrl, dshOperations.listPublicCities.path, "anonymous-owner");
  pageParameters(url, request);
  return readPage(await ownerRead(url, "page", request.signal), request, value => isPublicId(value) ? value : undefined, id => id);
}

export async function listPublicVerticals(
  baseUrl: string, cityId: string, options: Paging = {},
): Promise<PublicPage<PublicVertical>> {
  const request = { ...options };
  validateCityId(cityId);
  validatePublicPaging(request);
  const url = endpoint(baseUrl, dshOperations.listPublicVerticals.path, "anonymous-owner");
  url.searchParams.set("city_id", cityId);
  pageParameters(url, request);
  return readPage(await ownerRead(url, "page", request.signal), request, readVertical, item => item.id);
}

export async function listPublicStores(
  baseUrl: string, cityId: string, options: SearchPaging & { verticalId?: string } = {},
): Promise<PublicPage<PublicStore>> {
  const request = { ...options };
  validateCityId(cityId);
  validatePublicPaging(request);
  validatePublicSearch(request.query);
  if (request.verticalId !== undefined && !isPublicId(request.verticalId)) {
    throw new DshPublicError(400, "INVALID_VERTICAL");
  }
  const url = endpoint(baseUrl, dshOperations.listPublicStores.path, "anonymous-owner");
  url.searchParams.set("city_id", cityId);
  searchParameter(url, request);
  if (request.verticalId !== undefined) url.searchParams.set("vertical_id", request.verticalId);
  pageParameters(url, request);
  return readPage(await ownerRead(url, "page", request.signal), request, readStore, item => item.id,
    item => item.cityId === cityId && (request.verticalId === undefined || item.verticalId === request.verticalId));
}

export async function listMarketplaceOffers(
  baseUrl: string, cityId: string, options: SearchPaging & { verticalId?: string } = {},
): Promise<PublicPage<MarketplaceOffer>> {
  const request = { ...options };
  validateCityId(cityId);
  validatePublicPaging(request);
  validatePublicSearch(request.query);
  if (request.verticalId !== undefined && !isPublicId(request.verticalId)) {
    throw new DshPublicError(400, "INVALID_VERTICAL");
  }
  const url = endpoint(baseUrl, dshOperations.listMarketplaceOffers.path, "anonymous-owner");
  url.searchParams.set("city_id", cityId);
  searchParameter(url, request);
  if (request.verticalId !== undefined) url.searchParams.set("vertical_id", request.verticalId);
  pageParameters(url, request);
  return readPage(await ownerRead(url, "marketplace-page", request.signal), request, readMarketplaceOffer, item => item.offer.id,
    item => item.cityId === cityId && (request.verticalId === undefined || item.verticalId === request.verticalId));
}

export async function getPublicStore(
  baseUrl: string, storeId: string, signal?: AbortSignal, options: { includeProfile?: boolean } = {},
): Promise<PublicStoreDetail> {
  validateStoreId(storeId);
  const includeProfile = options.includeProfile === true;
  const url = endpoint(baseUrl, dshOperations.getPublicStore.path.replace("{id}", encodeURIComponent(storeId)), "anonymous-owner");
  if (includeProfile) url.searchParams.set("profile", "1");
  const value = readStoreDetail(await ownerRead(url, "detail", signal), includeProfile);
  if (!value || value.id !== storeId) throw invalidReceipt();
  return value;
}

export async function getPublicOffer(
  baseUrl: string, storeId: string, offerId: string, signal?: AbortSignal,
): Promise<PublicOffer> {
  validateStoreId(storeId);
  if (!isPublicId(offerId)) throw new DshPublicError(400, "INVALID_REQUEST");
  const path = dshOperations.getPublicOffer.path.replace("{id}", storeId).replace("{offerId}", offerId);
  const value = readOffer(await ownerRead(endpoint(baseUrl, path, "anonymous-owner"), "offer", signal));
  if (!value || value.storeId !== storeId || value.id !== offerId) throw invalidReceipt();
  return value;
}

export async function listPublicOffers(
  baseUrl: string, storeId: string, options: SearchPaging = {},
): Promise<PublicPage<PublicOffer>> {
  const request = { ...options };
  validateStoreId(storeId);
  validatePublicPaging(request);
  validatePublicSearch(request.query);
  const url = endpoint(baseUrl, dshOperations.listPublicOffers.path.replace("{id}", encodeURIComponent(storeId)), "anonymous-owner");
  searchParameter(url, request);
  pageParameters(url, request);
  return readPage(await ownerRead(url, "page", request.signal), request, readOffer, item => item.id,
    item => item.storeId === storeId);
}

export function parseOfferEstimateQuantity(raw: string): number | null {
  if (typeof raw !== "string" || !/^[1-9][0-9]{0,9}$/.test(raw)) return null;
  const quantity = Number(raw);
  return quantity <= 2147483647 ? quantity : null;
}

export async function estimatePublicOffer(
  baseUrl: string, storeId: string, offerId: string, quantity: number, signal?: AbortSignal,
): Promise<PublicOfferEstimate> {
  validateStoreId(storeId);
  if (!isPublicId(offerId) || parseOfferEstimateQuantity(String(quantity)) !== quantity) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  const path = dshOperations.estimatePublicOffer.path.replace("{id}", storeId).replace("{offerId}", offerId);
  const url = endpoint(baseUrl, path, "anonymous-owner");
  url.searchParams.set("quantity", String(quantity));
  const v = captureJsonRecord(await ownerRead(url, "estimate", signal), ["storeId", "offerId", "variantId", "quantity", "unitYer", "subtotalYer"]);
  if (!v ||
    v.storeId !== storeId || v.offerId !== offerId || !isPublicId(v.variantId) || v.quantity !== quantity ||
    !isDshInt64Yer(v.unitYer) || typeof v.subtotalYer !== "string" ||
    !/^[1-9][0-9]{0,28}$/.test(v.subtotalYer)) throw invalidReceipt();
  if (BigInt(v.unitYer) * BigInt(quantity) !== BigInt(v.subtotalYer)) throw invalidReceipt();
  return Object.freeze({ storeId, offerId, variantId: v.variantId, quantity, unitYer: v.unitYer, subtotalYer: v.subtotalYer });
}
