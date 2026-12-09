import { captureJsonArray, captureJsonRecord, exactJsonKeys } from "@bthwani/http-json";
import { type BrowserIdentitySession, isIdentityActorId, isIdentityCredential } from "@bthwani/identity";
import type { CheckoutFulfillmentMode } from "./customer-checkout-review.ts";
import { dshOperations } from "./generated/dsh-operations.ts";
import { isDateTime, ownerDateTimeParts } from "./owner-datetime.ts";
import { isIsolatedDshOrigin } from "./owner-endpoint.ts";
import { DshPublicError } from "./owner-error.ts";
import { createBrowserDshAccess, privateOwnerRequest } from "./private-owner-request.ts";
import { isDshOperationId, isOrderId, isOrderStageScope, isPublicId, type OrderStage, orderReadyStages as readyStages, orderInitialStages as stages, trimOwnerWhitespace, utf8Within } from "./wire-values.ts";

export type OrderPreparation = Readonly<{
  storeId: string;
  orderId: string;
  fulfillmentMode: CheckoutFulfillmentMode;
  stage: (typeof stages)[number] | (typeof readyStages)[CheckoutFulfillmentMode];
  version: number;
}>;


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
  const value = captureJsonRecord(raw);
  const invalid = () => new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  if (!value || value.actorId !== actorId || (storeId !== undefined && value.storeId !== storeId)) throw invalid();
  const hasCursor = Object.hasOwn(value, "nextCursor");
  const keys = ["actorId", "orders"];
  if (storeId !== undefined) keys.push("storeId");
  if (hasCursor) keys.push("nextCursor");
  const pageSize = 20;
  const rows = captureJsonArray(value.orders, pageSize);
  if (!rows || !exactJsonKeys(value, keys)) throw invalid();
  const seen = new Set<string>();
  let previous: DirectoryKey | undefined;
  if (after !== undefined) seen.add(after);
  const orders = rows.map(raw => {
    const entry = captureJsonRecord(raw);
    if (!entry || !exactJsonKeys(entry, ["orderId", "storeId", "confirmedAt"])) throw invalid();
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
  const record = captureJsonRecord(raw);
  if (!record || !exactJsonKeys(record, ["storeId", "orderId", "fulfillmentMode", "stage", "version"]) ||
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


export type OrderStageTarget = Readonly<{
  fulfillmentMode: CheckoutFulfillmentMode;
  stage: OrderStage;
  version: 0;
}> | Readonly<{
  fulfillmentMode: CheckoutFulfillmentMode;
  stage: OrderStage;
  version: number;
  targetMinutes: number;
  warningMinutes: number;
  approvedBy: string;
  reason: string;
  effectiveAt: string;
}>;

function stageTargetPath(mode: CheckoutFulfillmentMode, stage: OrderStage, version?: number): string {
  if (!isOrderStageScope(mode, stage) || (version !== undefined && (!Number.isSafeInteger(version) || version <= 0))) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  const path = dshOperations.readOrderStageTarget.path.replace("{mode}", mode).replace("{stage}", stage);
  return version === undefined ? path : path + "?version=" + version;
}

function parseStageTarget(raw: unknown, fulfillmentMode: CheckoutFulfillmentMode, stage: OrderStage, requested?: number): OrderStageTarget {
  const value = captureJsonRecord(raw);
  const invalid = () => new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  if (!value || value.fulfillmentMode !== fulfillmentMode || value.stage !== stage) throw invalid();
  const { version, targetMinutes, warningMinutes, approvedBy, reason, effectiveAt } = value;
  if (version === 0 && requested === undefined && exactJsonKeys(value, ["fulfillmentMode", "stage", "version"])) {
    return Object.freeze({ fulfillmentMode, stage, version: 0 });
  }
  if (!exactJsonKeys(value, ["fulfillmentMode", "stage", "version", "targetMinutes", "warningMinutes", "approvedBy", "reason", "effectiveAt"]) ||
      typeof version !== "number" || !Number.isSafeInteger(version) || version <= 0 || (requested !== undefined && version !== requested) ||
      typeof targetMinutes !== "number" || !Number.isInteger(targetMinutes) || targetMinutes < 1 || targetMinutes > 1440 ||
      typeof warningMinutes !== "number" || !Number.isInteger(warningMinutes) || warningMinutes < 0 || warningMinutes >= targetMinutes ||
      !isIdentityActorId(approvedBy) || typeof reason !== "string" || !reason || !utf8Within(reason, 1200) ||
      [...reason].length > 300 || trimOwnerWhitespace(reason) !== reason || /\p{Cc}/u.test(reason) ||
      !isDateTime(effectiveAt) || !effectiveAt.endsWith("Z") || effectiveAt.startsWith("0000") ||
      ownerDateTimeParts(effectiveAt).fraction.length > 9) throw invalid();
  return Object.freeze({ fulfillmentMode, stage, version, targetMinutes, warningMinutes, approvedBy, reason, effectiveAt });
}

export async function readOrderStageTarget(origin: string, bearer: string, mode: CheckoutFulfillmentMode, stage: OrderStage,
  version?: number, signal?: AbortSignal): Promise<OrderStageTarget> {
  if (!isIdentityCredential(bearer)) throw new DshPublicError(401, "UNAUTHENTICATED");
  const path = stageTargetPath(mode, stage, version);
  if (!isIsolatedDshOrigin(origin)) throw new DshPublicError(503, "OWNER_UNAVAILABLE");
  const raw = await privateOwnerRequest(origin, path, bearer, "GET", undefined, signal, [200], 4096);
  if (signal?.aborted) throw new DshPublicError(0, "OWNER_RESPONSE_STALE");
  return parseStageTarget(raw, mode, stage, version);
}

export function createBrowserOperatorOrderStageTarget(identityOrigin: string, dshOrigin: string, session: BrowserIdentitySession) {
  const { execute } = createBrowserDshAccess(identityOrigin, dshOrigin, session, ["operator"]);
  return (signal: AbortSignal, mode: CheckoutFulfillmentMode, stage: OrderStage, version?: number) =>
    execute(signal, "readOrderStageTarget", stageTargetPath(mode, stage, version), undefined,
      raw => parseStageTarget(raw, mode, stage, version), 4096);
}

export function prepareOrderStageTargetApproval(raw: unknown) {
  const data = captureJsonRecord(raw);
  if (!data || !exactJsonKeys(data, ["operationId", "expectedVersion", "targetMinutes", "warningMinutes", "reason"])) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  const { operationId, expectedVersion, targetMinutes, warningMinutes, reason } = data;
  if (!isDshOperationId(operationId) || typeof expectedVersion !== "number" || !Number.isSafeInteger(expectedVersion) ||
      expectedVersion < 0 || expectedVersion >= Number.MAX_SAFE_INTEGER ||
      typeof targetMinutes !== "number" || !Number.isInteger(targetMinutes) || targetMinutes < 1 || targetMinutes > 1440 ||
      typeof warningMinutes !== "number" || !Number.isInteger(warningMinutes) || warningMinutes < 0 || warningMinutes >= targetMinutes ||
      typeof reason !== "string" || !reason || !utf8Within(reason, 1200) || [...reason].length > 300 ||
      trimOwnerWhitespace(reason) !== reason || /\p{Cc}/u.test(reason)) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  return Object.freeze({ operationId, expectedVersion, targetMinutes, warningMinutes, reason });
}

export function createBrowserOperatorOrderStageTargetApproval(identityOrigin: string, dshOrigin: string, session: BrowserIdentitySession) {
  const { execute, session: admitted } = createBrowserDshAccess(identityOrigin, dshOrigin, session, ["operator"]);
  return (signal: AbortSignal, mode: CheckoutFulfillmentMode, stage: OrderStage, input: unknown) => {
    const command = prepareOrderStageTargetApproval(input);
    return execute(signal, "approveOrderStageTarget", stageTargetPath(mode, stage), command, raw => {
      const receipt = captureJsonRecord(raw);
      if (!receipt || !exactJsonKeys(receipt, ["target", "replay"]) || typeof receipt.replay !== "boolean") {
        throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
      }
      const target = parseStageTarget(receipt.target, mode, stage, command.expectedVersion + 1);
      if (!("targetMinutes" in target) || target.approvedBy !== admitted.actorId ||
          target.targetMinutes !== command.targetMinutes || target.warningMinutes !== command.warningMinutes ||
          target.reason !== command.reason) {
        throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
      }
      return Object.freeze({ target, replay: receipt.replay });
    }, 4096);
  };
}

function browserPreparation(execute: ReturnType<typeof createBrowserDshAccess>["execute"]) {
  return (signal: AbortSignal, storeId: string, orderId: string) =>
    execute(signal, "readOrderPreparation", preparationPath(storeId, orderId), undefined,
      raw => parsePreparation(raw, storeId, orderId), 4096);
}

/** Operator can read one scoped preparation milestone, not the customer directory. */
export function createBrowserOperatorOrderPreparation(identityOrigin: string, dshOrigin: string, session: BrowserIdentitySession) {
  return browserPreparation(createBrowserDshAccess(identityOrigin, dshOrigin, session, ["operator"]).execute);
}

/** The same owner projections and validation serve native and browser reads.
 * Browser grants are role-, destination-, operation- and family-bound. */
export function createBrowserCustomerOrders(identityOrigin: string, dshOrigin: string, session: BrowserIdentitySession) {
  const { execute, session: admitted } = createBrowserDshAccess(identityOrigin, dshOrigin, session, ["customer"]);
  const { actorId } = admitted;

  return {
    list(signal: AbortSignal, after?: string) {
      return execute(signal, "listCurrentCustomerOrders", directoryPath(undefined, after), undefined,
        raw => parseDirectory(raw, actorId, undefined, after), 8192);
    },
    preparation: browserPreparation(execute),
  };
}
