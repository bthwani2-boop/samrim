/**
 * Contract-bound DSH public discovery reads. No Store, price or financial writers.
 * Public wire format: paths/stores.yaml and paths/offers.yaml in the DSH OpenAPI owner.
 */
import { anonymousOwnerEndpoint, configuredOrigin, consumeOwnerResponse, DshPublicError, fetchOwnerHeaders, isPublicId, onlyKeys, readBoundedOwnerJSON, trimOwnerWhitespace } from "./client-core.ts";
import { dshOperations } from "./generated/dsh-operations.ts";

const orderabilityStates = ["OPEN_FOR_ORDERS", "CLOSED_BY_SCHEDULE", "PAUSED", "OPERATIONALLY_UNAVAILABLE"] as const;
export interface PublicVertical {
  id: string;
  storeCount: number;
}
export interface PublicStore {
  id: string;
  name: string;
  cityId: string;
  verticalId: string;
  orderabilityStatus: (typeof orderabilityStates)[number];
  orderingAvailable: false;
}
export type PublicStoreDetail = PublicStore & { description?: string };
export interface PublicOffer {
  id: string;
  storeId: string;
  name: string;
  variantId: string;
  priceYer: number | string;
  available: true;
}
export interface MarketplaceOffer {
  offer: PublicOffer;
  storeName: string;
  cityId: string;
  verticalId: string;
}
export interface PublicOfferEstimate {
  storeId: string;
  offerId: string;
  variantId: string;
  quantity: number;
  unitYer: string;
  subtotalYer: string;
}
export interface PublicPage<T> {
  items: T[];
  nextCursor?: string;
  revision: number;
}

type Paging = { cursor?: string; limit?: number; signal?: AbortSignal };
type SearchPaging = Paging & { query?: string };

const cursorPattern = /^[A-Za-z0-9_-]{1,512}$/;
const maxSafePriceYer = BigInt(Number.MAX_SAFE_INTEGER);
const maxPriceYer = 9223372036854775807n;

function invalidReceipt(): DshPublicError {
  return new DshPublicError(502, "OWNER_RESPONSE_INVALID");
}
function assertCurrent(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DshPublicError(0, "OWNER_RESPONSE_STALE");
}
function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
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
function parsePositiveInt64(value: unknown): bigint | null {
  if (typeof value !== "string" || !/^[1-9][0-9]{0,18}$/.test(value)) return null;
  const amount = BigInt(value);
  return amount <= maxPriceYer ? amount : null;
}
export function isPublicOfferPriceYer(value: unknown): value is PublicOffer["priceYer"] {
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0;
  const amount = parsePositiveInt64(value);
  return amount !== null && amount > maxSafePriceYer;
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
          const body = record(await readBoundedOwnerJSON(response, 4096, undefined, signal, "private-json"));
          if (body && onlyKeys(body, ["error"]) && typeof body.error === "string" && codes.includes(body.error)) {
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

// Wire validators reject coercion and additional private fields. The owner
// remains responsible for publication, eligibility and inventory decisions.
function isStore(value: unknown): value is PublicStore {
  return isStoreDetail(value, false);
}
function isStoreDetail(value: unknown, includeProfile: boolean): value is PublicStoreDetail {
  const v = record(value);
  const keys = ["id", "name", "cityId", "verticalId", "orderabilityStatus", "orderingAvailable"];
  if (includeProfile) keys.push("description");
  return v !== null &&
    onlyKeys(v, keys) && (!Object.hasOwn(v, "description") || isPublicName(v.description, 1000)) &&
    isPublicId(v.id) && isPublicName(v.name, 120) && isPublicId(v.cityId) &&
    isPublicId(v.verticalId) && isOrderability(v.orderabilityStatus) && v.orderingAvailable === false;
}
function isVertical(value: unknown): value is PublicVertical {
  const v = record(value);
  return v !== null && onlyKeys(v, ["id", "storeCount"]) && isPublicId(v.id) &&
    typeof v.storeCount === "number" && Number.isSafeInteger(v.storeCount) && v.storeCount >= 1;
}
function isOffer(value: unknown): value is PublicOffer {
  const v = record(value);
  return v !== null &&
    onlyKeys(v, ["id", "storeId", "name", "variantId", "priceYer", "available"]) &&
    isPublicId(v.id) && isPublicId(v.storeId) && isPublicName(v.name, 160) &&
    isPublicId(v.variantId) && isPublicOfferPriceYer(v.priceYer) && v.available === true;
}
function isMarketplaceOffer(value: unknown): value is MarketplaceOffer {
  const v = record(value);
  return v !== null && onlyKeys(v, ["offer", "storeName", "cityId", "verticalId"]) &&
    isOffer(v.offer) && isPublicName(v.storeName, 120) && isPublicId(v.cityId) && isPublicId(v.verticalId);
}
function readPage<T>(
  value: unknown, options: Paging, validate: (v: unknown) => v is T,
  identity: (item: T) => string, inScope: (item: T) => boolean = () => true,
): PublicPage<T> {
  const page = record(value);
  const limit = options.limit ?? 20;
  if (!page || !onlyKeys(page, ["items", "revision", "nextCursor"]) ||
      !Array.isArray(page.items) || page.items.length > limit ||
      typeof page.revision !== "number" || !Number.isSafeInteger(page.revision) || page.revision < 0) {
    throw invalidReceipt();
  }
  // The owner issues a continuation only after LIMIT + 1 proves more rows
  // in this revision. An issued cursor cannot lead to an empty same-revision
  // page or refer to revision zero (the owner rejects such cursor tokens).
  const next = page.nextCursor;
  if ((options.cursor !== undefined && (page.items.length === 0 || page.revision === 0)) ||
      (next !== undefined && (typeof next !== "string" || !cursorPattern.test(next) ||
        next === options.cursor || page.items.length !== limit || page.revision === 0))) {
    throw invalidReceipt();
  }
  const items: T[] = [];
  const seen = new Set<string>();
  for (const item of page.items) {
    if (!validate(item) || !inScope(item)) throw invalidReceipt();
    const id = identity(item);
    if (seen.has(id)) throw invalidReceipt();
    seen.add(id);
    items.push(item);
  }
  return { items, revision: page.revision, ...(typeof next === "string" ? { nextCursor: next } : {}) };
}

function validatePublicPaging(options: Paging): void {
  if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 50)) {
    throw new DshPublicError(400, "INVALID_LIMIT");
  }
  if (options.cursor !== undefined && (typeof options.cursor !== "string" || !cursorPattern.test(options.cursor))) {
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
  const url = anonymousOwnerEndpoint(baseUrl, dshOperations.listPublicCities.path);
  pageParameters(url, request);
  return readPage(await ownerRead(url, "page", request.signal), request, isPublicId, id => id);
}

export async function listPublicVerticals(
  baseUrl: string, cityId: string, options: Paging = {},
): Promise<PublicPage<PublicVertical>> {
  const request = { ...options };
  validateCityId(cityId);
  validatePublicPaging(request);
  const url = anonymousOwnerEndpoint(baseUrl, dshOperations.listPublicVerticals.path);
  url.searchParams.set("city_id", cityId);
  pageParameters(url, request);
  return readPage(await ownerRead(url, "page", request.signal), request, isVertical, item => item.id);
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
  const url = anonymousOwnerEndpoint(baseUrl, dshOperations.listPublicStores.path);
  url.searchParams.set("city_id", cityId);
  searchParameter(url, request);
  if (request.verticalId !== undefined) url.searchParams.set("vertical_id", request.verticalId);
  pageParameters(url, request);
  return readPage(await ownerRead(url, "page", request.signal), request, isStore, item => item.id,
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
  const url = anonymousOwnerEndpoint(baseUrl, dshOperations.listMarketplaceOffers.path);
  url.searchParams.set("city_id", cityId);
  searchParameter(url, request);
  if (request.verticalId !== undefined) url.searchParams.set("vertical_id", request.verticalId);
  pageParameters(url, request);
  return readPage(await ownerRead(url, "marketplace-page", request.signal), request, isMarketplaceOffer, item => item.offer.id,
    item => item.cityId === cityId && (request.verticalId === undefined || item.verticalId === request.verticalId));
}

export async function getPublicStore(
  baseUrl: string, storeId: string, signal?: AbortSignal, options: { includeProfile?: boolean } = {},
): Promise<PublicStoreDetail> {
  validateStoreId(storeId);
  const includeProfile = options.includeProfile === true;
  const url = anonymousOwnerEndpoint(baseUrl, dshOperations.getPublicStore.path.replace("{id}", encodeURIComponent(storeId)));
  if (includeProfile) url.searchParams.set("profile", "1");
  let value: unknown;
  try {
    value = await ownerRead(url, "detail", signal);
  } catch (error) {
    // Older DSH deployments reject the optional selector. Re-read the
    // unqualified projection from the same owner under the same signal.
    if (includeProfile && error instanceof DshPublicError && error.status === 400 && error.code === "INVALID_REQUEST") {
      return getPublicStore(baseUrl, storeId, signal);
    }
    throw error;
  }
  if (!isStoreDetail(value, includeProfile) || value.id !== storeId) throw invalidReceipt();
  return value;
}

export async function getPublicOffer(
  baseUrl: string, storeId: string, offerId: string, signal?: AbortSignal,
): Promise<PublicOffer> {
  validateStoreId(storeId);
  if (!isPublicId(offerId)) throw new DshPublicError(400, "INVALID_REQUEST");
  const path = dshOperations.getPublicOffer.path.replace("{id}", storeId).replace("{offerId}", offerId);
  const value = await ownerRead(anonymousOwnerEndpoint(baseUrl, path), "offer", signal);
  if (!isOffer(value) || value.storeId !== storeId || value.id !== offerId) throw invalidReceipt();
  return value;
}

export async function listPublicOffers(
  baseUrl: string, storeId: string, options: SearchPaging = {},
): Promise<PublicPage<PublicOffer>> {
  const request = { ...options };
  validateStoreId(storeId);
  validatePublicPaging(request);
  validatePublicSearch(request.query);
  const url = anonymousOwnerEndpoint(baseUrl, dshOperations.listPublicOffers.path.replace("{id}", encodeURIComponent(storeId)));
  searchParameter(url, request);
  pageParameters(url, request);
  return readPage(await ownerRead(url, "page", request.signal), request, isOffer, item => item.id,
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
  const url = anonymousOwnerEndpoint(baseUrl, path);
  url.searchParams.set("quantity", String(quantity));
  const v = record(await ownerRead(url, "estimate", signal));
  if (!v || !onlyKeys(v, ["storeId", "offerId", "variantId", "quantity", "unitYer", "subtotalYer"]) ||
    v.storeId !== storeId || v.offerId !== offerId || !isPublicId(v.variantId) || v.quantity !== quantity ||
    typeof v.unitYer !== "string" || typeof v.subtotalYer !== "string" ||
    !/^[1-9][0-9]{0,28}$/.test(v.subtotalYer)) throw invalidReceipt();
  const unit = parsePositiveInt64(v.unitYer);
  if (unit === null || unit * BigInt(quantity) !== BigInt(v.subtotalYer)) throw invalidReceipt();
  return { storeId, offerId, variantId: v.variantId, quantity, unitYer: v.unitYer, subtotalYer: v.subtotalYer };
}
