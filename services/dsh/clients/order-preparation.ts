import { type BrowserIdentitySession, createBrowserIdentitySession, identitySessionExpiryMilliseconds, isIdentityActorId, isIdentityCredential } from "@bthwani/identity";
import { DshPublicError, isDateTime, isIsolatedDshOrigin, isPublicId, ownerDateTimeParts } from "./client-core.ts";
import type { CheckoutFulfillmentMode } from "./customer-checkout-review.ts";
import { dshOperations } from "./generated/dsh-operations.ts";
import { exactOwnerKeys, ownerList, ownerRecord } from "./owner-data.ts";
import { browserOwnerRequest, privateOwnerRequest } from "./private-owner-request.ts";

const stages = ["CREATED", "MERCHANT_ACCEPTED", "PREPARING"] as const;
const readyStages = {
  BTHWANI_CAPTAIN: "READY_FOR_DISPATCH",
  PARTNER_CAPTAIN: "READY_FOR_STORE_CAPTAIN",
  CUSTOMER_PICKUP: "READY_FOR_PICKUP",
} as const satisfies Record<CheckoutFulfillmentMode, string>;

export type OrderPreparation = Readonly<{
  storeId: string;
  orderId: string;
  fulfillmentMode: CheckoutFulfillmentMode;
  stage: (typeof stages)[number] | (typeof readyStages)[CheckoutFulfillmentMode];
  version: number;
}>;

export function isOrderId(value: unknown): value is string {
  return typeof value === "string" && value.length === 38 && /^order-[a-f0-9]{32}$/.test(value);
}

type OrderDirectoryEntry = Readonly<{ orderId: string; storeId: string; confirmedAt: string }>;
export type CustomerOrderDirectory = Readonly<{
  actorId: string;
  orders: readonly OrderDirectoryEntry[];
  nextCursor?: string;
}>;
export type MerchantOrderDirectory = CustomerOrderDirectory & Readonly<{ storeId: string }>;
type DirectoryKey = { second: number; fraction: string; orderId: string; confirmedAt: string };

// DSH uses (confirmed_at DESC, order_id DESC with C collation). Resolve
// offsets at whole-second precision, preserving all owner fractional digits.
function directoryKey(orderId: string, confirmedAt: unknown): DirectoryKey | undefined {
  if (!isDateTime(confirmedAt)) return undefined;
  const parts = ownerDateTimeParts(confirmedAt);
  const utc = new Date(parts.wholeSecond);
  const year = utc.getUTCFullYear();
  // The owner emits only UTC years 1–9999. Validate the normalized instant.
  if (!(year >= 1 && year <= 9999)) return undefined;
  return {
    second: utc.getTime(),
    fraction: parts.significantFraction,
    orderId,
    confirmedAt: utc.toISOString().slice(0, 19) + (parts.fraction ? "." + parts.fraction : "") + "Z",
  };
}

function precedes(left: DirectoryKey, right: DirectoryKey): boolean {
  if (left.second !== right.second) return left.second > right.second;
  if (left.fraction !== right.fraction) return left.fraction > right.fraction;
  return left.orderId > right.orderId;
}

/** Compare two already admitted owner entries at a page boundary. */
export function orderDirectoryEntryPrecedes(left: OrderDirectoryEntry, right: OrderDirectoryEntry): boolean {
  const a = directoryKey(left.orderId, left.confirmedAt);
  const b = directoryKey(right.orderId, right.confirmedAt);
  return a !== undefined && b !== undefined && precedes(a, b);
}

export async function listCurrentCustomerOrders(origin: string, bearer: string, actorId: string, after?: string,
  signal?: AbortSignal): Promise<CustomerOrderDirectory> {
  return requestOrderDirectory(origin, bearer, actorId, undefined, after, signal);
}

export async function listCurrentMerchantStoreOrders(origin: string, bearer: string, actorId: string, storeId: string,
  after?: string, signal?: AbortSignal): Promise<MerchantOrderDirectory> {
  if (!isPublicId(storeId)) throw new DshPublicError(400, "INVALID_REQUEST");
  const page = await requestOrderDirectory(origin, bearer, actorId, storeId, after, signal);
  return { ...page, storeId };
}

async function requestOrderDirectory(origin: string, bearer: string, actorId: string, storeId: string | undefined,
  after?: string, signal?: AbortSignal): Promise<CustomerOrderDirectory> {
  if (!isIdentityCredential(bearer)) throw new DshPublicError(401, "UNAUTHENTICATED");
  if (!isIdentityActorId(actorId) || (after !== undefined && !isOrderId(after))) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  if (!isIsolatedDshOrigin(origin)) throw new DshPublicError(503, "OWNER_UNAVAILABLE");
  const value = await privateOwnerRequest(origin, directoryPath(storeId, after), bearer, "GET", undefined, signal, [200], 8192);
  if (signal?.aborted) throw new DshPublicError(0, "OWNER_RESPONSE_STALE");
  return parseDirectory(value, actorId, storeId, after);
}

function directoryPath(storeId: string | undefined, after?: string) {
  if ((storeId !== undefined && !isPublicId(storeId)) || (after !== undefined && !isOrderId(after))) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  const route = storeId === undefined ? dshOperations.listCurrentCustomerOrders.path :
    dshOperations.listCurrentMerchantStoreOrders.path.replace("{storeID}", storeId);
  return after === undefined ? route : route + "?after=" + after;
}

function parseDirectory(raw: unknown, actorId: string, storeId: string | undefined, after?: string): CustomerOrderDirectory {
  const value = ownerRecord(raw);
  const invalid = () => new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  if (!value || value.actorId !== actorId || (storeId !== undefined && value.storeId !== storeId)) throw invalid();
  const hasCursor = Object.hasOwn(value, "nextCursor");
  const keys = ["actorId", "orders"];
  if (storeId !== undefined) keys.push("storeId");
  if (hasCursor) keys.push("nextCursor");
  const pageSize = 20;
  const rows = ownerList(value.orders, pageSize);
  if (!rows || !exactOwnerKeys(value, keys)) throw invalid();
  const seen = new Set<string>();
  let previous: DirectoryKey | undefined;
  if (after !== undefined) seen.add(after);
  const orders = rows.map(raw => {
    const entry = ownerRecord(raw);
    if (!entry || !exactOwnerKeys(entry, ["orderId", "storeId", "confirmedAt"])) throw invalid();
    if (!isOrderId(entry.orderId) || seen.has(entry.orderId) || !isPublicId(entry.storeId) ||
      (storeId !== undefined && entry.storeId !== storeId)) throw invalid();
    const { orderId, confirmedAt } = entry;
    const current = directoryKey(orderId, confirmedAt);
    if (!current || (previous && !precedes(previous, current))) throw invalid();
    previous = current;
    seen.add(orderId);
    return { orderId, storeId: entry.storeId, confirmedAt: current.confirmedAt };
  });
  if (!hasCursor) return { actorId, orders };
  const nextCursor = value.nextCursor;
  if (!isOrderId(nextCursor) || orders.length !== pageSize || orders.at(-1)?.orderId !== nextCursor) throw invalid();
  return { actorId, orders, nextCursor };
}

export async function readOrderPreparation(origin: string, bearer: string, storeId: string, orderId: string,
  signal?: AbortSignal): Promise<OrderPreparation> {
  if (!isIdentityCredential(bearer)) throw new DshPublicError(401, "UNAUTHENTICATED");
  if (!isPublicId(storeId) || !isOrderId(orderId)) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  if (!isIsolatedDshOrigin(origin)) throw new DshPublicError(503, "OWNER_UNAVAILABLE");
  const raw = await privateOwnerRequest(origin, preparationPath(storeId, orderId), bearer, "GET", undefined, signal, [200], 4096);
  if (signal?.aborted) throw new DshPublicError(0, "OWNER_RESPONSE_STALE");
  return parsePreparation(raw, storeId, orderId);
}

function preparationPath(storeId: string, orderId: string) {
  if (!isPublicId(storeId) || !isOrderId(orderId)) throw new DshPublicError(400, "INVALID_REQUEST");
  return dshOperations.readOrderPreparation.path.replace("{storeID}", storeId).replace("{orderID}", orderId);
}

function parsePreparation(raw: unknown, storeId: string, orderId: string): OrderPreparation {
  const record = ownerRecord(raw);
  if (!record || !exactOwnerKeys(record, ["storeId", "orderId", "fulfillmentMode", "stage", "version"]) ||
      record.storeId !== storeId || record.orderId !== orderId) throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  const { fulfillmentMode, stage, version } = record;
  if (typeof fulfillmentMode !== "string" || !Object.hasOwn(readyStages, fulfillmentMode) ||
      typeof version !== "number" || !Number.isInteger(version) || version < 1 || version > 4) {
    throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  }
  const mode = fulfillmentMode as CheckoutFulfillmentMode;
  const expectedStage = version === 4 ? readyStages[mode] : stages[version - 1];
  if (!expectedStage || stage !== expectedStage) throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  return { storeId, orderId, fulfillmentMode: mode, stage: expectedStage, version };
}


/** The same owner projections and validation serve native and browser reads.
 * Browser grants are role-, destination-, operation- and family-bound. */
export function createBrowserCustomerOrders(identityOrigin: string, dshOrigin: string, session: BrowserIdentitySession) {
  const { actorId, familyId, role, sessionExpiresAt } = session;
  if (role !== "customer" || !isIdentityActorId(actorId)) throw new DshPublicError(401, "UNAUTHENTICATED");
  const family = Object.freeze({ actorId, familyId });
  const initialExpiry = identitySessionExpiryMilliseconds(sessionExpiresAt);
  const identity = createBrowserIdentitySession(identityOrigin, "customer");

  async function execute<T>(signal: AbortSignal, operation: "listCurrentCustomerOrders" | "readOrderPreparation",
    path: string, parse: (raw: unknown) => T, maxBytes: number): Promise<{ value: T; expiresAt: number }> {
    if (initialExpiry === null || initialExpiry <= Date.now()) throw new DshPublicError(401, "UNAUTHENTICATED");
    const { grant, expiresAt: grantExpiry } = await identity.authorizeOwner(signal, family, operation);
    signal.throwIfAborted();
    if (Math.min(initialExpiry, grantExpiry) <= Date.now()) throw new DshPublicError(401, "UNAUTHENTICATED");
    let result: { value: T } | undefined;
    let failure: unknown;
    try {
      result = { value: parse(await browserOwnerRequest(dshOrigin, path, grant, "GET", undefined, signal, maxBytes)) };
    } catch (error) { failure = error; }
    signal.throwIfAborted();
    const current = await identity.observe(signal, family);
    signal.throwIfAborted();
    if (!current.enabled || !current.session) throw new DshPublicError(401, "UNAUTHENTICATED");
    const currentExpiry = identitySessionExpiryMilliseconds(current.session.sessionExpiresAt);
    if (currentExpiry === null || grantExpiry <= Date.now()) throw new DshPublicError(503, "OWNER_UNAVAILABLE");
    const expiresAt = Math.min(initialExpiry, currentExpiry);
    if (expiresAt <= Date.now()) throw new DshPublicError(401, "UNAUTHENTICATED");
    if (!result) throw failure;
    return { value: result.value, expiresAt };
  }

  return {
    list(signal: AbortSignal, after?: string) {
      return execute(signal, "listCurrentCustomerOrders", directoryPath(undefined, after),
        raw => parseDirectory(raw, actorId, undefined, after), 8192);
    },
    preparation(signal: AbortSignal, storeId: string, orderId: string) {
      return execute(signal, "readOrderPreparation", preparationPath(storeId, orderId),
        raw => parsePreparation(raw, storeId, orderId), 4096);
    },
  };
}
