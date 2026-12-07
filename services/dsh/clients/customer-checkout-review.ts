import { captureJsonArray, captureJsonRecord, exactJsonKeys } from "@bthwani/http-json";
import { isIdentityActorId } from "@bthwani/identity";
import { type DeliveryServiceability, type DistanceFeeEstimate, isCustomerAddressId, parseDeliveryServiceability, parseDistanceFeeEstimate } from "./customer-addresses.ts";
import { type CustomerCartMerchandiseEstimate, parseCustomerCartMerchandiseEstimate } from "./customer-cart.ts";
import { dshOperations } from "./generated/dsh-operations.ts";
import { isDateTime, ownerTimestampFitsStorage } from "./owner-datetime.ts";
import { DshPublicError } from "./owner-error.ts";
import { privateOwnerRequest } from "./private-owner-request.ts";
import { isStoreRelation, type StoreRelation } from "./store-relation.ts";
import { isDshOperationId, isPublicId } from "./wire-values.ts";

// Response, not the 8 KiB recipient request: up to 20 merchandise rows,
// three actor identifiers (128 bytes each, up to sixfold JSON escaping),
// Store/city identifiers, schedule and geographic evidence fit within 16 KiB.
export const customerCheckoutReviewMaxBytes = 16 * 1024;
// A single intent has only the bounded scalar actor, Store and operation
// identifiers and selection; no merchandise rows or contact details.
export const customerCheckoutIntentReceiptMaxBytes = 4 * 1024;

export type CheckoutSalesChannel = "DIRECT" | "MARKETPLACE";
export type CheckoutRecipientPurpose = "SELF" | "OTHER";
export type CheckoutFulfillmentMode = "BTHWANI_CAPTAIN" | "PARTNER_CAPTAIN" | "CUSTOMER_PICKUP";
export type CustomerCheckoutReviewInput = Readonly<{
  expectedCartVersion: number; salesChannel: CheckoutSalesChannel; recipientPurpose: CheckoutRecipientPurpose; fulfillmentMode: CheckoutFulfillmentMode;
  addressId?: string; expectedAddressVersion?: number; recipientName?: string; recipientPhone?: string; deliveryInstructions?: string;
}>;
export type CustomerCheckoutBlocker = "FULFILLMENT_MODE_NOT_ADMITTED" | "PAYABLE_QUOTE_NOT_AVAILABLE" |
  "PAYMENT_ALLOCATION_NOT_AVAILABLE" | "ADDRESS_UNSERVICEABLE";
type CityFulfillmentPolicy = Readonly<{storeRelation: StoreRelation} & (
  {status: "UNCONFIGURED"} |
  {status: "ALLOWED_BY_CITY_POLICY" | "DENIED_BY_CITY_POLICY"; version: number}
)>;
export type CustomerCheckoutReview = Readonly<{
  actorId: string; storeId: string; cartVersion: number; salesChannel: CheckoutSalesChannel;
  recipientPurpose: CheckoutRecipientPurpose; fulfillmentMode: CheckoutFulfillmentMode;
  merchandise: CustomerCartMerchandiseEstimate; delivery?: DeliveryServiceability;
  distanceFeeEstimate?: DistanceFeeEstimate;
  checkoutReady: false; blockers: readonly CustomerCheckoutBlocker[];
  storeSchedule: Readonly<
    {status: "UNAVAILABLE"} |
    {status: "OPEN_BY_SCHEDULE" | "CLOSED_BY_SCHEDULE"; version: number} |
    {status: "PAUSED"; version: number; pausedUntil?: string}
  >;
  cityFulfillmentPolicy: CityFulfillmentPolicy;
}>;

function version(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}
function recipientText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 2 * max &&
    !/^\p{White_Space}|\p{White_Space}$/u.test(value) &&
    [...value].length <= max && !/[\p{Cc}\p{Cf}\p{Cs}\uFFFD]/u.test(value);
}
function invalid(): never { throw new DshPublicError(502, "OWNER_RESPONSE_INVALID"); }

// Capture only the exact scalar wire fields. One detached command binds
// validation, serialization and owner readback, including optional PII.
function submission(raw: unknown): CustomerCheckoutReviewInput | undefined {
  const value = captureJsonRecord(raw);
  if (!value) return undefined;
  const { expectedCartVersion, salesChannel, recipientPurpose, fulfillmentMode } = value;
  if (!version(expectedCartVersion) || (salesChannel !== "DIRECT" && salesChannel !== "MARKETPLACE") ||
    (recipientPurpose !== "SELF" && recipientPurpose !== "OTHER") ||
    (fulfillmentMode !== "CUSTOMER_PICKUP" && fulfillmentMode !== "BTHWANI_CAPTAIN" && fulfillmentMode !== "PARTNER_CAPTAIN")) return undefined;
  const common: CustomerCheckoutReviewInput = { expectedCartVersion, salesChannel, recipientPurpose, fulfillmentMode };
  const keys = ["expectedCartVersion", "salesChannel", "recipientPurpose", "fulfillmentMode"];
  let recipient: Pick<CustomerCheckoutReviewInput, "recipientName" | "recipientPhone" | "deliveryInstructions"> = {};
  if (recipientPurpose === "OTHER") {
    const { recipientName, recipientPhone } = value;
    if (!recipientText(recipientName, 100) || typeof recipientPhone !== "string" || !/^\+[1-9][0-9]{7,14}$/.test(recipientPhone)) return undefined;
    keys.push("recipientName", "recipientPhone");
    recipient = { recipientName, recipientPhone };
    if (fulfillmentMode !== "CUSTOMER_PICKUP" && Object.hasOwn(value, "deliveryInstructions")) {
      const { deliveryInstructions } = value;
      if (!recipientText(deliveryInstructions, 300)) return undefined;
      keys.push("deliveryInstructions");
      recipient = { ...recipient, deliveryInstructions };
    }
  }
  if (fulfillmentMode === "CUSTOMER_PICKUP") {
    return exactJsonKeys(value, keys) ? { ...common, ...recipient } : undefined;
  }
  const { addressId, expectedAddressVersion } = value;
  keys.push("addressId", "expectedAddressVersion");
  if (!exactJsonKeys(value, keys) || typeof addressId !== "string" || !isCustomerAddressId(addressId) || !version(expectedAddressVersion)) return undefined;
  return { ...common, ...recipient, addressId, expectedAddressVersion };
}
/** Detached exact wire fields for a purchase attempt; never invokes accessors. */
export function captureCustomerCheckoutReviewInput(value: unknown): CustomerCheckoutReviewInput | undefined {
  const admitted = submission(value);
  return admitted ? Object.freeze(admitted) : undefined;
}

export function validCustomerCheckoutReviewInput(value: unknown): value is CustomerCheckoutReviewInput {
  return submission(value) !== undefined;
}

function scheduleFrom(raw: unknown): CustomerCheckoutReview["storeSchedule"] {
  const value = captureJsonRecord(raw);
  if (!value) invalid();
  const { status, version: scheduleVersion } = value;
  if (status === "UNAVAILABLE" && exactJsonKeys(value, ["status"])) return Object.freeze({ status });
  if (!version(scheduleVersion)) invalid();
  if ((status === "OPEN_BY_SCHEDULE" || status === "CLOSED_BY_SCHEDULE" || status === "PAUSED") &&
    exactJsonKeys(value, ["status", "version"])) return Object.freeze({ status, version: scheduleVersion });
  if (status === "PAUSED" && exactJsonKeys(value, ["status", "version", "pausedUntil"])) {
    const { pausedUntil } = value;
    // This is current persisted Store evidence, not a historical command
    // receipt. Preserve UTC and bounded wire precision without rounding.
    if (isDateTime(pausedUntil) && pausedUntil.endsWith("Z") &&
      !pausedUntil.startsWith("0000-") && pausedUntil.length <= 30 &&
      ownerTimestampFitsStorage(pausedUntil)) return Object.freeze({ status, version: scheduleVersion, pausedUntil });
  }
  return invalid();
}

function cityFulfillmentFrom(raw: unknown, channel: CheckoutSalesChannel): CityFulfillmentPolicy {
  const value = captureJsonRecord(raw);
  if (!value) invalid();
  const { storeRelation, status } = value;
  if (!isStoreRelation(storeRelation) ||
    (channel === "MARKETPLACE" && storeRelation !== "MARKETPLACE")) invalid();
  if (status === "UNCONFIGURED" && exactJsonKeys(value, ["storeRelation", "status"])) return Object.freeze({ storeRelation, status });
  if ((status === "ALLOWED_BY_CITY_POLICY" || status === "DENIED_BY_CITY_POLICY") &&
    exactJsonKeys(value, ["storeRelation", "status", "version"]) && version(value.version)) {
    return Object.freeze({ storeRelation, status, version: value.version });
  }
  return invalid();
}

function reviewFrom(value: unknown, storeId: string, actorId: string, input: CustomerCheckoutReviewInput): CustomerCheckoutReview {
  const raw = captureJsonRecord(value);
  if (!raw) invalid();
  const keys = ["actorId", "storeId", "cartVersion", "salesChannel", "recipientPurpose", "fulfillmentMode",
    "merchandise", "checkoutReady", "blockers", "storeSchedule", "cityFulfillmentPolicy"];
  if (input.addressId !== undefined) keys.push("delivery");
  if (Object.hasOwn(raw, "distanceFeeEstimate")) keys.push("distanceFeeEstimate");
  if (!exactJsonKeys(raw, keys) || raw.actorId !== actorId || raw.storeId !== storeId || raw.cartVersion !== input.expectedCartVersion ||
    raw.salesChannel !== input.salesChannel || raw.recipientPurpose !== input.recipientPurpose ||
    raw.fulfillmentMode !== input.fulfillmentMode || raw.checkoutReady !== false) invalid();
  const storeSchedule = scheduleFrom(raw.storeSchedule);
  const cityFulfillmentPolicy = cityFulfillmentFrom(raw.cityFulfillmentPolicy, input.salesChannel);
  let merchandise: CustomerCartMerchandiseEstimate;
  let delivery: DeliveryServiceability | undefined;
  try {
    merchandise = parseCustomerCartMerchandiseEstimate(raw.merchandise, storeId, actorId, input.expectedCartVersion);
    if (input.addressId !== undefined) {
      const received = captureJsonRecord(raw.delivery);
      if (!received || Object.hasOwn(received, "distanceFeeEstimate")) invalid();
      if (Object.hasOwn(received, "evidence")) {
        const evidence = captureJsonRecord(received.evidence);
        if (!evidence) invalid();
        received.evidence = evidence;
      }
      delivery = parseDeliveryServiceability(received, actorId, storeId, input.addressId);
      if (!delivery.evidence || delivery.evidence.addressVersion !== input.expectedAddressVersion) invalid();
    }
  } catch { return invalid(); }
  const distanceFeeEstimate = Object.hasOwn(raw, "distanceFeeEstimate") ? parseDistanceFeeEstimate(raw.distanceFeeEstimate, delivery) : undefined;
  const blockers: CustomerCheckoutBlocker[] = ["FULFILLMENT_MODE_NOT_ADMITTED", "PAYABLE_QUOTE_NOT_AVAILABLE", "PAYMENT_ALLOCATION_NOT_AVAILABLE"];
  if (delivery?.status === "UNSERVICEABLE") blockers.push("ADDRESS_UNSERVICEABLE");
  const returned = captureJsonArray(raw.blockers, blockers.length);
  if (!returned || returned.length !== blockers.length ||
    blockers.some((blocker, index) => returned[index] !== blocker)) invalid();
  return Object.freeze({ actorId, storeId, cartVersion: input.expectedCartVersion, salesChannel: input.salesChannel,
    recipientPurpose: input.recipientPurpose, fulfillmentMode: input.fulfillmentMode, merchandise,
    ...(delivery ? { delivery } : {}), ...(distanceFeeEstimate ? { distanceFeeEstimate } : {}),
    checkoutReady: false, blockers: Object.freeze(blockers), storeSchedule, cityFulfillmentPolicy });
}

export function parseCustomerCheckoutReview(raw: unknown, storeId: string, actorId: string,
  input: CustomerCheckoutReviewInput): CustomerCheckoutReview {
  const submitted = submission(input);
  if (!submitted || !isPublicId(storeId) || !isIdentityActorId(actorId)) invalid();
  return reviewFrom(raw, storeId, actorId, submitted);
}

export async function reviewCurrentCustomerCheckout(origin: string, bearer: string, actorId: string,
  storeId: string, input: CustomerCheckoutReviewInput, signal?: AbortSignal): Promise<CustomerCheckoutReview> {
  const submitted = submission(input);
  if (!isPublicId(storeId) || !isIdentityActorId(actorId) || !submitted) throw new DshPublicError(400, "INVALID_REQUEST");
  const operation = dshOperations.reviewCurrentCustomerCheckout;
  const value = await privateOwnerRequest(origin, operation.path.replace("{storeID}", storeId), bearer, operation.method, submitted, signal, [200], customerCheckoutReviewMaxBytes);
  if (signal?.aborted) throw new DshPublicError(0, "OWNER_RESPONSE_STALE");
  return reviewFrom(value, storeId, actorId, submitted);
}

// An intent receipt proves only that DSH recorded the original purchase
// selection. A quote, inventory claim, WLT allocation and Order are distinct.
export type CustomerCheckoutIntentReceipt = Readonly<{
  checkoutId: string; operationId: string; actorId: string; storeId: string; cartVersion: number;
  salesChannel: CheckoutSalesChannel; recipientPurpose: CheckoutRecipientPurpose;
  fulfillmentMode: CheckoutFulfillmentMode; status: "INTENT_RECORDED";
}>;

/** The DSH-issued checkout identity, distinct from broader WLT funding references. */
export function isCustomerCheckoutId(value: unknown): value is string {
  return typeof value === "string" && value.length === 41 && /^checkout-[a-f0-9]{32}$/.test(value);
}

function intentReceipt(raw: unknown, actorId: string, storeId: string, operationId: string): CustomerCheckoutIntentReceipt {
  const value = captureJsonRecord(raw);
  if (!value || !exactJsonKeys(value, ["checkoutId", "operationId", "actorId", "storeId", "cartVersion",
    "salesChannel", "recipientPurpose", "fulfillmentMode", "status"])) invalid();
  const { checkoutId, cartVersion, salesChannel, recipientPurpose, fulfillmentMode, status } = value;
  if (!isCustomerCheckoutId(checkoutId) ||
    value.actorId !== actorId || value.storeId !== storeId || value.operationId !== operationId ||
    !version(cartVersion) || (salesChannel !== "DIRECT" && salesChannel !== "MARKETPLACE") ||
    (recipientPurpose !== "SELF" && recipientPurpose !== "OTHER") ||
    (fulfillmentMode !== "CUSTOMER_PICKUP" && fulfillmentMode !== "PARTNER_CAPTAIN" && fulfillmentMode !== "BTHWANI_CAPTAIN") ||
    status !== "INTENT_RECORDED") invalid();
  return Object.freeze({ checkoutId, operationId, actorId, storeId, cartVersion, salesChannel, recipientPurpose, fulfillmentMode, status });
}

export function parseCustomerCheckoutIntentReceipt(raw: unknown, actorId: string, storeId: string, operationId: string,
  input?: CustomerCheckoutReviewInput): CustomerCheckoutIntentReceipt {
  if (!isIdentityActorId(actorId) || !isPublicId(storeId) || !isDshOperationId(operationId)) invalid();
  const receipt = intentReceipt(raw, actorId, storeId, operationId);
  if (input !== undefined) {
    const submitted = submission(input);
    if (!submitted || receipt.cartVersion !== submitted.expectedCartVersion || receipt.salesChannel !== submitted.salesChannel ||
      receipt.recipientPurpose !== submitted.recipientPurpose || receipt.fulfillmentMode !== submitted.fulfillmentMode) invalid();
  }
  return receipt;
}

export async function recordCurrentCustomerCheckoutIntent(origin: string, bearer: string, actorId: string,
  storeId: string, operationId: string, input: CustomerCheckoutReviewInput, signal?: AbortSignal): Promise<CustomerCheckoutIntentReceipt> {
  const submitted = submission(input);
  if (!isPublicId(storeId) || !isIdentityActorId(actorId) || !isDshOperationId(operationId) || !submitted) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  const operation = dshOperations.recordCurrentCustomerCheckoutIntent;
  const value = await privateOwnerRequest(origin, operation.path.replace("{storeID}", storeId).replace("{operationID}", operationId),
    bearer, operation.method, submitted, signal, [200], customerCheckoutIntentReceiptMaxBytes);
  if (signal?.aborted) throw new DshPublicError(0, "OPERATION_RESULT_UNKNOWN");
  try {
    return parseCustomerCheckoutIntentReceipt(value, actorId, storeId, operationId, submitted);
  } catch { throw new DshPublicError(502, "OPERATION_RESULT_UNKNOWN"); }
}

export async function readCurrentCustomerCheckoutIntent(origin: string, bearer: string, actorId: string,
  storeId: string, operationId: string, signal?: AbortSignal): Promise<CustomerCheckoutIntentReceipt> {
  if (!isPublicId(storeId) || !isIdentityActorId(actorId) || !isDshOperationId(operationId)) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  const operation = dshOperations.readCurrentCustomerCheckoutIntent;
  const value = await privateOwnerRequest(origin, operation.path.replace("{storeID}", storeId).replace("{operationID}", operationId),
    bearer, operation.method, undefined, signal, [200], customerCheckoutIntentReceiptMaxBytes);
  if (signal?.aborted) throw new DshPublicError(0, "OWNER_RESPONSE_STALE");
  return parseCustomerCheckoutIntentReceipt(value, actorId, storeId, operationId);
}

export type CustomerCheckoutIntentPage = Readonly<{
  actorId: string; storeId: string; intents: readonly CustomerCheckoutIntentReceipt[]; nextCursor?: string;
}>;
const intentPageLimit = 20;
export const customerCheckoutIntentPageMaxBytes = 64 * 1024;

export function parseCustomerCheckoutIntentPage(raw: unknown, actorId: string, storeId: string, after = ""): CustomerCheckoutIntentPage {
  const page = captureJsonRecord(raw);
  if (!page || !isIdentityActorId(actorId) || !isPublicId(storeId) || (after !== "" && !isDshOperationId(after))) invalid();
  const hasCursor = Object.hasOwn(page, "nextCursor");
  if (!exactJsonKeys(page, hasCursor ? ["actorId", "storeId", "intents", "nextCursor"] : ["actorId", "storeId", "intents"]) ||
      page.actorId !== actorId || page.storeId !== storeId) invalid();
  const rows = captureJsonArray(page.intents, intentPageLimit);
  if (!rows) invalid();
  let previous = after;
  const intents: CustomerCheckoutIntentReceipt[] = [];
  const checkoutIds = new Set<string>();
  for (const row of rows) {
    const value = captureJsonRecord(row);
    if (!value || !isDshOperationId(value.operationId) || value.operationId <= previous) invalid();
    const receipt = intentReceipt(value, actorId, storeId, value.operationId);
    if (checkoutIds.has(receipt.checkoutId)) invalid();
    checkoutIds.add(receipt.checkoutId);
    intents.push(receipt);
    previous = receipt.operationId;
  }
  if (hasCursor && (intents.length !== intentPageLimit || page.nextCursor !== previous)) invalid();

  return Object.freeze({ actorId, storeId, intents: Object.freeze(intents), ...(hasCursor ? { nextCursor: previous } : {}) });
}

export async function listCurrentCustomerCheckoutIntents(origin: string, bearer: string, actorId: string,
  storeId: string, after?: string, signal?: AbortSignal): Promise<CustomerCheckoutIntentPage> {
  if (!isPublicId(storeId) || !isIdentityActorId(actorId) || (after !== undefined && !isDshOperationId(after))) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  const operation = dshOperations.listCurrentCustomerCheckoutIntents;
  const path = operation.path.replace("{storeID}", storeId) + (after === undefined ? "" : "?after=" + encodeURIComponent(after));
  const value = await privateOwnerRequest(origin, path, bearer, operation.method, undefined, signal, [200], customerCheckoutIntentPageMaxBytes);
  if (signal?.aborted) throw new DshPublicError(0, "OWNER_RESPONSE_STALE");
  return parseCustomerCheckoutIntentPage(value, actorId, storeId, after);
}

export type CheckoutCompositionChild = Readonly<{ storeId: string; operationId: string }>;
export type CustomerCheckoutComposition = Readonly<{
  parentCheckoutId: string; actorId: string; operationId: string;
  children: readonly CustomerCheckoutIntentReceipt[]; status: "COMPOSITION_RECORDED";
}>;

export const checkoutCompositionMaxChildren = 20;
export const checkoutCompositionMaxBytes = 64 * 1024;

export function captureCheckoutCompositionChildren(raw: unknown): readonly CheckoutCompositionChild[] | undefined {
  const list = captureJsonArray(raw, checkoutCompositionMaxChildren);
  if (!list || list.length < 2) return undefined;
  const operations = new Set<string>(), stores = new Set<string>();
  const children: CheckoutCompositionChild[] = [];
  for (const row of list) {
    const child = captureJsonRecord(row);
    if (!child || !exactJsonKeys(child, ["storeId", "operationId"]) ||
        !isPublicId(child.storeId) || !isDshOperationId(child.operationId) ||
        stores.has(child.storeId) || operations.has(child.operationId)) return undefined;
    stores.add(child.storeId);
    operations.add(child.operationId);
    children.push(Object.freeze({ storeId: child.storeId, operationId: child.operationId }));
  }
  return Object.freeze(children.sort((a, b) => a.storeId < b.storeId ? -1 : a.storeId > b.storeId ? 1 : 0));
}

/** Read a composition or bind a mutation receipt to the exact submitted selection. */
export function parseCustomerCheckoutComposition(raw: unknown, actorId: string, operationId: string,
  selected?: readonly CheckoutCompositionChild[]): CustomerCheckoutComposition {
  const expected = selected === undefined ? undefined : captureCheckoutCompositionChildren(selected);
  if (selected !== undefined && expected === undefined) invalid();
  const value = captureJsonRecord(raw);
  if (!value || !isIdentityActorId(actorId) || !isDshOperationId(operationId) ||
      !exactJsonKeys(value, ["parentCheckoutId", "actorId", "operationId", "children", "status"]) ||
      value.actorId !== actorId || value.operationId !== operationId || value.status !== "COMPOSITION_RECORDED" ||
      typeof value.parentCheckoutId !== "string" || value.parentCheckoutId.length !== 47 ||
      !/^multi-checkout-[a-f0-9]{32}$/.test(value.parentCheckoutId)) invalid();
  const rows = captureJsonArray(value.children, checkoutCompositionMaxChildren);
  if (!rows || rows.length < 2 || (expected && rows.length !== expected.length)) invalid();
  const children: CustomerCheckoutIntentReceipt[] = [];
  const operations = new Set<string>(), checkouts = new Set<string>();
  let previous = "";
  for (const row of rows) {
    const child = captureJsonRecord(row);
    if (!child || !isPublicId(child.storeId) || !isDshOperationId(child.operationId) ||
        child.storeId <= previous || operations.has(child.operationId)) invalid();
    const receipt = intentReceipt(child, actorId, child.storeId, child.operationId);
    const submitted = expected?.[children.length];
    if (checkouts.has(receipt.checkoutId) ||
      (submitted && (submitted.storeId !== receipt.storeId || submitted.operationId !== receipt.operationId))) invalid();
    children.push(receipt);
    operations.add(receipt.operationId);
    checkouts.add(receipt.checkoutId);
    previous = receipt.storeId;
  }
  return Object.freeze({ parentCheckoutId: value.parentCheckoutId, actorId, operationId, children: Object.freeze(children), status: "COMPOSITION_RECORDED" });
}

export async function recordCurrentCustomerCheckoutComposition(origin: string, bearer: string, actorId: string,
  operationId: string, selected: readonly CheckoutCompositionChild[], signal?: AbortSignal): Promise<CustomerCheckoutComposition> {
  const children = captureCheckoutCompositionChildren(selected);
  if (!isIdentityActorId(actorId) || !isDshOperationId(operationId) || !children) throw new DshPublicError(400, "INVALID_REQUEST");
  const operation = dshOperations.recordCurrentCustomerCheckoutComposition;
  const raw = await privateOwnerRequest(origin, operation.path.replace("{operationID}", operationId),
    bearer, operation.method, { children }, signal, [200], checkoutCompositionMaxBytes);
  if (signal?.aborted) throw new DshPublicError(0, "OPERATION_RESULT_UNKNOWN");
  try {
    return parseCustomerCheckoutComposition(raw, actorId, operationId, children);
  } catch { throw new DshPublicError(502, "OPERATION_RESULT_UNKNOWN"); }
}

export async function readCurrentCustomerCheckoutComposition(origin: string, bearer: string, actorId: string,
  operationId: string, signal?: AbortSignal): Promise<CustomerCheckoutComposition> {
  if (!isIdentityActorId(actorId) || !isDshOperationId(operationId)) throw new DshPublicError(400, "INVALID_REQUEST");
  const operation = dshOperations.readCurrentCustomerCheckoutComposition;
  const raw = await privateOwnerRequest(origin, operation.path.replace("{operationID}", operationId),
    bearer, operation.method, undefined, signal, [200], checkoutCompositionMaxBytes);
  if (signal?.aborted) throw new DshPublicError(0, "OWNER_RESPONSE_STALE");
  return parseCustomerCheckoutComposition(raw, actorId, operationId);
}
