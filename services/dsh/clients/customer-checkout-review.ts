import { type BrowserIdentitySession, createBrowserIdentitySession, isIdentityActorId } from "@bthwani/identity";
import { DshPublicError, isDateTime, isPublicId, ownerTimestampFitsStorage } from "./client-core.ts";
import { type DeliveryServiceability, type DistanceFeeEstimate, isCustomerAddressId, parseDeliveryServiceability, parseDistanceFeeEstimate } from "./customer-addresses.ts";
import { type CustomerCartMerchandiseEstimate, parseCustomerCartMerchandiseEstimate } from "./customer-cart.ts";
import { dshOperations } from "./generated/dsh-operations.ts";
import { exactOwnerKeys, ownerList, ownerRecord } from "./owner-data.ts";
import { browserCartOwnerRequest, privateOwnerRequest } from "./private-owner-request.ts";

// Owner wire budget includes maximum escaped recipient and delivery text.
export const customerCheckoutReviewMaxBytes = 8 * 1024;

export type CheckoutSalesChannel = "DIRECT" | "MARKETPLACE";
export type CheckoutRecipientPurpose = "SELF" | "OTHER";
export type CheckoutFulfillmentMode = "BTHWANI_CAPTAIN" | "PARTNER_CAPTAIN" | "CUSTOMER_PICKUP";
export type CustomerCheckoutReviewInput = Readonly<{
  expectedCartVersion: number; salesChannel: CheckoutSalesChannel; recipientPurpose: CheckoutRecipientPurpose; fulfillmentMode: CheckoutFulfillmentMode;
  addressId?: string; expectedAddressVersion?: number; recipientName?: string; recipientPhone?: string; deliveryInstructions?: string;
}>;
export type CustomerCheckoutBlocker = "FULFILLMENT_MODE_NOT_ADMITTED" | "PAYABLE_QUOTE_NOT_AVAILABLE" |
  "PAYMENT_ALLOCATION_NOT_AVAILABLE" | "ADDRESS_UNSERVICEABLE";
type CityFulfillmentPolicy = Readonly<{storeRelation: "DIRECT" | "MARKETPLACE"} & (
  {status: "UNCONFIGURED"} |
  {status: "ALLOWED_BY_CITY_POLICY" | "DENIED_BY_CITY_POLICY"; version: number}
)>;
export type CustomerCheckoutReview = Readonly<{
  actorId: string; storeId: string; cartVersion: number; salesChannel: CheckoutSalesChannel;
  recipientPurpose: CheckoutRecipientPurpose; fulfillmentMode: CheckoutFulfillmentMode;
  merchandise: CustomerCartMerchandiseEstimate; delivery?: DeliveryServiceability;
  distanceFeeEstimate?: DistanceFeeEstimate;
  checkoutReady: false; blockers: CustomerCheckoutBlocker[];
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
  const value = ownerRecord(raw);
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
    return exactOwnerKeys(value, keys) ? { ...common, ...recipient } : undefined;
  }
  const { addressId, expectedAddressVersion } = value;
  keys.push("addressId", "expectedAddressVersion");
  if (!exactOwnerKeys(value, keys) || typeof addressId !== "string" || !isCustomerAddressId(addressId) || !version(expectedAddressVersion)) return undefined;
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
  const value = ownerRecord(raw);
  if (!value) invalid();
  const { status, version: scheduleVersion } = value;
  if (status === "UNAVAILABLE" && exactOwnerKeys(value, ["status"])) return { status };
  if (!version(scheduleVersion)) invalid();
  if ((status === "OPEN_BY_SCHEDULE" || status === "CLOSED_BY_SCHEDULE" || status === "PAUSED") &&
    exactOwnerKeys(value, ["status", "version"])) return { status, version: scheduleVersion };
  if (status === "PAUSED" && exactOwnerKeys(value, ["status", "version", "pausedUntil"])) {
    const { pausedUntil } = value;
    // This is current persisted Store evidence, not a historical command
    // receipt. Preserve UTC and bounded wire precision without rounding.
    if (isDateTime(pausedUntil) && pausedUntil.endsWith("Z") &&
      !pausedUntil.startsWith("0000-") && pausedUntil.length <= 30 &&
      ownerTimestampFitsStorage(pausedUntil)) return { status, version: scheduleVersion, pausedUntil };
  }
  return invalid();
}

function cityFulfillmentFrom(raw: unknown, channel: CheckoutSalesChannel): CityFulfillmentPolicy {
  const value = ownerRecord(raw);
  if (!value) invalid();
  const { storeRelation, status } = value;
  if ((storeRelation !== "DIRECT" && storeRelation !== "MARKETPLACE") ||
    (channel === "MARKETPLACE" && storeRelation !== "MARKETPLACE")) invalid();
  if (status === "UNCONFIGURED" && exactOwnerKeys(value, ["storeRelation", "status"])) return { storeRelation, status };
  if ((status === "ALLOWED_BY_CITY_POLICY" || status === "DENIED_BY_CITY_POLICY") &&
    exactOwnerKeys(value, ["storeRelation", "status", "version"]) && version(value.version)) {
    return { storeRelation, status, version: value.version };
  }
  return invalid();
}

function reviewFrom(value: unknown, storeId: string, actorId: string, input: CustomerCheckoutReviewInput): CustomerCheckoutReview {
  const raw = ownerRecord(value);
  if (!raw) invalid();
  const keys = ["actorId", "storeId", "cartVersion", "salesChannel", "recipientPurpose", "fulfillmentMode",
    "merchandise", "checkoutReady", "blockers", "storeSchedule", "cityFulfillmentPolicy"];
  if (input.addressId !== undefined) keys.push("delivery");
  if (Object.hasOwn(raw, "distanceFeeEstimate")) keys.push("distanceFeeEstimate");
  if (!exactOwnerKeys(raw, keys) || raw.actorId !== actorId || raw.storeId !== storeId || raw.cartVersion !== input.expectedCartVersion ||
    raw.salesChannel !== input.salesChannel || raw.recipientPurpose !== input.recipientPurpose ||
    raw.fulfillmentMode !== input.fulfillmentMode || raw.checkoutReady !== false) invalid();
  const storeSchedule = scheduleFrom(raw.storeSchedule);
  const cityFulfillmentPolicy = cityFulfillmentFrom(raw.cityFulfillmentPolicy, input.salesChannel);
  let merchandise: CustomerCartMerchandiseEstimate;
  let delivery: DeliveryServiceability | undefined;
  try {
    merchandise = parseCustomerCartMerchandiseEstimate(raw.merchandise, storeId, actorId, input.expectedCartVersion);
    if (input.addressId !== undefined) {
      const received = ownerRecord(raw.delivery);
      if (!received || Object.hasOwn(received, "distanceFeeEstimate")) invalid();
      if (Object.hasOwn(received, "evidence")) {
        const evidence = ownerRecord(received.evidence);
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
  const returned = ownerList(raw.blockers, blockers.length);
  if (!returned || returned.length !== blockers.length ||
    blockers.some((blocker, index) => returned[index] !== blocker)) invalid();
  return { actorId, storeId, cartVersion: input.expectedCartVersion, salesChannel: input.salesChannel,
    recipientPurpose: input.recipientPurpose, fulfillmentMode: input.fulfillmentMode, merchandise,
    ...(delivery ? { delivery } : {}), ...(distanceFeeEstimate ? { distanceFeeEstimate } : {}),
    checkoutReady: false, blockers, storeSchedule, cityFulfillmentPolicy };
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
  const value = await privateOwnerRequest(origin, operation.path.replace("{storeID}", storeId), bearer, operation.method, submitted, signal);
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

function intentOperation(value: unknown): value is string {
  return typeof value === "string" && value.length >= 8 && value.length <= 128 && !/[^A-Za-z0-9._-]/.test(value);
}

function intentReceipt(raw: unknown, actorId: string, storeId: string, operationId: string): CustomerCheckoutIntentReceipt {
  const value = ownerRecord(raw);
  if (!value || !exactOwnerKeys(value, ["checkoutId", "operationId", "actorId", "storeId", "cartVersion",
    "salesChannel", "recipientPurpose", "fulfillmentMode", "status"])) invalid();
  const { checkoutId, cartVersion, salesChannel, recipientPurpose, fulfillmentMode, status } = value;
  if (typeof checkoutId !== "string" || checkoutId.length !== 41 || !/^checkout-[a-f0-9]{32}$/.test(checkoutId) ||
    value.actorId !== actorId || value.storeId !== storeId || value.operationId !== operationId ||
    !version(cartVersion) || (salesChannel !== "DIRECT" && salesChannel !== "MARKETPLACE") ||
    (recipientPurpose !== "SELF" && recipientPurpose !== "OTHER") ||
    (fulfillmentMode !== "CUSTOMER_PICKUP" && fulfillmentMode !== "PARTNER_CAPTAIN" && fulfillmentMode !== "BTHWANI_CAPTAIN") ||
    status !== "INTENT_RECORDED") invalid();
  return { checkoutId, operationId, actorId, storeId, cartVersion, salesChannel, recipientPurpose, fulfillmentMode, status };
}

export function parseCustomerCheckoutIntentReceipt(raw: unknown, actorId: string, storeId: string, operationId: string,
  input?: CustomerCheckoutReviewInput): CustomerCheckoutIntentReceipt {
  if (!isIdentityActorId(actorId) || !isPublicId(storeId) || !intentOperation(operationId)) invalid();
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
  if (!isPublicId(storeId) || !isIdentityActorId(actorId) || !intentOperation(operationId) || !submitted) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  const operation = dshOperations.recordCurrentCustomerCheckoutIntent;
  const value = await privateOwnerRequest(origin, operation.path.replace("{storeID}", storeId).replace("{operationID}", operationId),
    bearer, operation.method, submitted, signal);
  if (signal?.aborted) throw new DshPublicError(0, "OPERATION_RESULT_UNKNOWN");
  try {
    return parseCustomerCheckoutIntentReceipt(value, actorId, storeId, operationId, submitted);
  } catch { throw new DshPublicError(502, "OPERATION_RESULT_UNKNOWN"); }
}

export async function readCurrentCustomerCheckoutIntent(origin: string, bearer: string, actorId: string,
  storeId: string, operationId: string, signal?: AbortSignal): Promise<CustomerCheckoutIntentReceipt> {
  if (!isPublicId(storeId) || !isIdentityActorId(actorId) || !intentOperation(operationId)) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  const operation = dshOperations.readCurrentCustomerCheckoutIntent;
  const value = await privateOwnerRequest(origin, operation.path.replace("{storeID}", storeId).replace("{operationID}", operationId),
    bearer, operation.method, undefined, signal);
  if (signal?.aborted) throw new DshPublicError(0, "OWNER_RESPONSE_STALE");
  return parseCustomerCheckoutIntentReceipt(value, actorId, storeId, operationId);
}

export type CustomerCheckoutIntentPage = Readonly<{
  actorId: string; storeId: string; intents: CustomerCheckoutIntentReceipt[]; nextCursor?: string;
}>;
const intentPageLimit = 20;
export const customerCheckoutIntentPageMaxBytes = 64 * 1024;

export function parseCustomerCheckoutIntentPage(raw: unknown, actorId: string, storeId: string, after = ""): CustomerCheckoutIntentPage {
  const page = ownerRecord(raw);
  if (!page || !isIdentityActorId(actorId) || !isPublicId(storeId) || (after !== "" && !intentOperation(after))) invalid();
  const hasCursor = Object.hasOwn(page, "nextCursor");
  if (!exactOwnerKeys(page, hasCursor ? ["actorId", "storeId", "intents", "nextCursor"] : ["actorId", "storeId", "intents"]) ||
      page.actorId !== actorId || page.storeId !== storeId) invalid();
  const rows = ownerList(page.intents, intentPageLimit);
  if (!rows) invalid();
  let previous = after;
  const intents: CustomerCheckoutIntentReceipt[] = [];
  const checkoutIds = new Set<string>();
  for (const row of rows) {
    const value = ownerRecord(row);
    if (!value || !intentOperation(value.operationId) || value.operationId <= previous) invalid();
    const receipt = intentReceipt(value, actorId, storeId, value.operationId);
    if (checkoutIds.has(receipt.checkoutId)) invalid();
    checkoutIds.add(receipt.checkoutId);
    intents.push(receipt);
    previous = receipt.operationId;
  }
  if (!hasCursor) return { actorId, storeId, intents };
  if (intents.length !== intentPageLimit || page.nextCursor !== previous) invalid();
  return { actorId, storeId, intents, nextCursor: previous };
}

export async function listCurrentCustomerCheckoutIntents(origin: string, bearer: string, actorId: string,
  storeId: string, after?: string, signal?: AbortSignal): Promise<CustomerCheckoutIntentPage> {
  if (!isPublicId(storeId) || !isIdentityActorId(actorId) || (after !== undefined && !intentOperation(after))) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  const operation = dshOperations.listCurrentCustomerCheckoutIntents;
  const path = operation.path.replace("{storeID}", storeId) + (after === undefined ? "" : "?after=" + encodeURIComponent(after));
  const value = await privateOwnerRequest(origin, path, bearer, operation.method, undefined, signal, [200], customerCheckoutIntentPageMaxBytes);
  if (signal?.aborted) throw new DshPublicError(0, "OWNER_RESPONSE_STALE");
  return parseCustomerCheckoutIntentPage(value, actorId, storeId, after);
}

export function createBrowserCustomerCheckoutIntents(identityOrigin: string, origin: string, session: BrowserIdentitySession) {
  const identity = createBrowserIdentitySession(identityOrigin, "customer");
  async function request(operation: "listCurrentCustomerCheckoutIntents" | "readCurrentCustomerCheckoutIntent" | "recordCurrentCustomerCheckoutIntent",
    store: string, operationId: string | undefined, after: string | undefined, signal: AbortSignal,
    submitted?: CustomerCheckoutReviewInput, dispatch?: () => void): Promise<unknown> {
    if (!isPublicId(store) || (operationId !== undefined && !intentOperation(operationId)) ||
        (after !== undefined && !intentOperation(after))) throw new DshPublicError(400, "INVALID_REQUEST");
    const route = dshOperations[operation];
    const path = route.path.replace("{storeID}", store).replace("{operationID}", operationId ?? "") +
      (after === undefined ? "" : "?after=" + encodeURIComponent(after));
    const { grant } = await identity.authorizeCart(signal, session, operation);
    signal.throwIfAborted();
    dispatch?.();
    return browserCartOwnerRequest(origin, path, grant, route.method, submitted, signal,
      operation === "listCurrentCustomerCheckoutIntents" ? customerCheckoutIntentPageMaxBytes : 4096);
  }
  return {
    async list(store: string, after: string | undefined, signal: AbortSignal) {
      const value = await request("listCurrentCustomerCheckoutIntents", store, undefined, after, signal);
      return parseCustomerCheckoutIntentPage(value, session.actorId, store, after);
    },
    async read(store: string, operationId: string, signal: AbortSignal) {
      const value = await request("readCurrentCustomerCheckoutIntent", store, operationId, undefined, signal);
      return parseCustomerCheckoutIntentReceipt(value, session.actorId, store, operationId);
    },
    async record(store: string, operationId: string, input: CustomerCheckoutReviewInput, signal: AbortSignal, dispatch: () => void) {
      const submitted = submission(input);
      if (!submitted) throw new DshPublicError(400, "INVALID_REQUEST");
      const value = await request("recordCurrentCustomerCheckoutIntent", store, operationId, undefined, signal, submitted, dispatch);
      return parseCustomerCheckoutIntentReceipt(value, session.actorId, store, operationId, submitted);
    },
  };
}

export type CheckoutCompositionChild = Readonly<{ storeId: string; operationId: string }>;
export type CustomerCheckoutComposition = Readonly<{
  parentCheckoutId: string; actorId: string; operationId: string;
  children: CustomerCheckoutIntentReceipt[]; status: "COMPOSITION_RECORDED";
}>;

export const checkoutCompositionMaxChildren = 20;
export const checkoutCompositionMaxBytes = 64 * 1024;

export function captureCheckoutCompositionChildren(raw: unknown): CheckoutCompositionChild[] | undefined {
  const list = ownerList(raw, checkoutCompositionMaxChildren);
  if (!list || list.length < 2) return undefined;
  const operations = new Set<string>(), stores = new Set<string>();
  const children: CheckoutCompositionChild[] = [];
  for (const row of list) {
    const child = ownerRecord(row);
    if (!child || !exactOwnerKeys(child, ["storeId", "operationId"]) ||
        !isPublicId(child.storeId) || !intentOperation(child.operationId) ||
        stores.has(child.storeId) || operations.has(child.operationId)) return undefined;
    stores.add(child.storeId);
    operations.add(child.operationId);
    children.push({ storeId: child.storeId, operationId: child.operationId });
  }
  return children.sort((a, b) => a.storeId < b.storeId ? -1 : a.storeId > b.storeId ? 1 : 0);
}

export function parseCustomerCheckoutComposition(raw: unknown, actorId: string, operationId: string): CustomerCheckoutComposition {
  const value = ownerRecord(raw);
  if (!value || !isIdentityActorId(actorId) || !intentOperation(operationId) ||
      !exactOwnerKeys(value, ["parentCheckoutId", "actorId", "operationId", "children", "status"]) ||
      value.actorId !== actorId || value.operationId !== operationId || value.status !== "COMPOSITION_RECORDED" ||
      typeof value.parentCheckoutId !== "string" || value.parentCheckoutId.length !== 47 ||
      !/^multi-checkout-[a-f0-9]{32}$/.test(value.parentCheckoutId)) invalid();
  const rows = ownerList(value.children, checkoutCompositionMaxChildren);
  if (!rows || rows.length < 2) invalid();
  const children: CustomerCheckoutIntentReceipt[] = [];
  const operations = new Set<string>(), checkouts = new Set<string>();
  let previous = "";
  for (const row of rows) {
    const child = ownerRecord(row);
    if (!child || !isPublicId(child.storeId) || !intentOperation(child.operationId) ||
        child.storeId <= previous || operations.has(child.operationId)) invalid();
    const receipt = intentReceipt(child, actorId, child.storeId, child.operationId);
    if (checkouts.has(receipt.checkoutId)) invalid();
    children.push(receipt);
    operations.add(receipt.operationId);
    checkouts.add(receipt.checkoutId);
    previous = receipt.storeId;
  }
  return { parentCheckoutId: value.parentCheckoutId, actorId, operationId, children, status: "COMPOSITION_RECORDED" };
}

export async function recordCurrentCustomerCheckoutComposition(origin: string, bearer: string, actorId: string,
  operationId: string, selected: readonly CheckoutCompositionChild[], signal?: AbortSignal): Promise<CustomerCheckoutComposition> {
  const children = captureCheckoutCompositionChildren(selected);
  if (!isIdentityActorId(actorId) || !intentOperation(operationId) || !children) throw new DshPublicError(400, "INVALID_REQUEST");
  const operation = dshOperations.recordCurrentCustomerCheckoutComposition;
  const raw = await privateOwnerRequest(origin, operation.path.replace("{operationID}", operationId),
    bearer, operation.method, { children }, signal, [200], checkoutCompositionMaxBytes);
  if (signal?.aborted) throw new DshPublicError(0, "OPERATION_RESULT_UNKNOWN");
  try {
    const result = parseCustomerCheckoutComposition(raw, actorId, operationId);
    if (result.children.length !== children.length || children.some((child, i) =>
        child.storeId !== result.children[i]?.storeId || child.operationId !== result.children[i]?.operationId)) invalid();
    return result;
  } catch { throw new DshPublicError(502, "OPERATION_RESULT_UNKNOWN"); }
}

export async function readCurrentCustomerCheckoutComposition(origin: string, bearer: string, actorId: string,
  operationId: string, signal?: AbortSignal): Promise<CustomerCheckoutComposition> {
  if (!isIdentityActorId(actorId) || !intentOperation(operationId)) throw new DshPublicError(400, "INVALID_REQUEST");
  const operation = dshOperations.readCurrentCustomerCheckoutComposition;
  const raw = await privateOwnerRequest(origin, operation.path.replace("{operationID}", operationId),
    bearer, operation.method, undefined, signal, [200], checkoutCompositionMaxBytes);
  if (signal?.aborted) throw new DshPublicError(0, "OWNER_RESPONSE_STALE");
  return parseCustomerCheckoutComposition(raw, actorId, operationId);
}
