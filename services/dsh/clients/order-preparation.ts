import { isIdentityActorId, isIdentityCredential } from "@bthwani/identity";
import { DshPublicError, isDateTime, isIsolatedDshOrigin, isPublicId } from "./client-core.ts";
import type { CheckoutFulfillmentMode } from "./customer-checkout-review.ts";
import { dshOperations } from "./generated/dsh-operations.ts";
import { exactOwnerKeys, ownerList, ownerRecord } from "./owner-data.ts";
import { privateOwnerRequest } from "./private-owner-request.ts";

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

function isOrderId(value: unknown): value is string {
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
function directoryKey(orderId: string, confirmedAt: string): DirectoryKey | undefined {
  const offset = confirmedAt.endsWith("Z") ? "Z" : confirmedAt.slice(-6);
  const utc = new Date(confirmedAt.slice(0, 19) + offset);
  const year = utc.getUTCFullYear();
  // The owner emits only UTC years 1–9999. Validate the normalized instant.
  if (!(year >= 1 && year <= 9999)) return undefined;
  const fraction = confirmedAt.slice(19).match(/^\.\d+/)?.[0] ?? "";
  return {
    second: utc.getTime(),
    fraction: fraction.slice(1).replace(/0+$/, ""),
    orderId,
    confirmedAt: `${utc.toISOString().slice(0, 19)}${fraction}Z`,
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
  const operation = storeId === undefined ? dshOperations.listCurrentCustomerOrders : dshOperations.listCurrentMerchantStoreOrders;
  const route = storeId === undefined ? operation.path : operation.path.replace("{storeID}", storeId);
  const path = after === undefined ? route : route + "?after=" + after;
  const value = ownerRecord(await privateOwnerRequest(origin, path, bearer, operation.method, undefined, signal, [200], 8192));
  if (signal?.aborted) throw new DshPublicError(0, "OWNER_RESPONSE_STALE");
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
      (storeId !== undefined && entry.storeId !== storeId) || !isDateTime(entry.confirmedAt)) throw invalid();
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
  const operation = dshOperations.readOrderPreparation;
  const path = operation.path.replace("{storeID}", storeId).replace("{orderID}", orderId);
  const record = ownerRecord(await privateOwnerRequest(origin, path, bearer, operation.method, undefined, signal, [200], 4096));
  if (signal?.aborted) throw new DshPublicError(0, "OWNER_RESPONSE_STALE");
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
