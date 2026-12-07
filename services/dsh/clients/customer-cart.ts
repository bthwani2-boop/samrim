import { captureJsonArray, captureJsonRecord, exactJsonKeys } from "@bthwani/http-json";
import { isIdentityActorId, isIdentityCredential } from "@bthwani/identity";
import { dshOperations } from "./generated/dsh-operations.ts";
import { isIsolatedDshOrigin } from "./owner-endpoint.ts";
/** DSH owns Customer Cart drafts; neither the SDK nor UI can author price or Order truth. */
import { DshPublicError } from "./owner-error.ts";
import { privateOwnerRequest } from "./private-owner-request.ts";
import { isDshInt64Yer, isDshOperationId, isPublicId, maxDshInt64Yer } from "./wire-values.ts";

export interface CustomerCartLine {
  readonly offerId: string;
  readonly variantId: string;
  readonly name: string;
  readonly quantity: number;
  readonly previewUnitYer: string;
  readonly previewAvailable: boolean;
}
export interface CustomerCart {
  readonly actorId: string;
  readonly storeId: string;
  readonly version: number;
  readonly lines: readonly CustomerCartLine[];
}
export interface CustomerCartChange {
  readonly operationId: string;
  readonly expectedVersion: number;
  readonly lines: readonly Readonly<{ offerId: string; quantity: number }>[];
}
export interface CustomerCartResult {
  readonly cart: CustomerCart;
  readonly replay: boolean;
}
/** DSH-priced read-only merchandise subtotal. No delivery fees, order or WLT authorization. */
export interface CustomerCartMerchandiseEstimateLine {
  readonly offerId: string;
  readonly variantId: string;
  readonly quantity: number;
  readonly unitYer: string;
  readonly lineTotalYer: string;
}
export interface CustomerCartMerchandiseEstimate {
  readonly actorId: string;
  readonly storeId: string;
  readonly cartVersion: number;
  readonly lines: readonly CustomerCartMerchandiseEstimateLine[];
  readonly merchandiseSubtotalYer: string;
  readonly checkoutReady: false;
}
export class DshCartError extends DshPublicError {
  constructor(status: number, code: string, settledExpiresAt?: number) {
    super(status, code, settledExpiresAt);
    this.name = "DshCartError";
  }
}


export function isDefinitiveCustomerCartRejection(error: unknown): error is DshCartError & { status: 400 | 404 | 409 } {
  return error instanceof DshCartError && (
    (error.status === 400 && error.code === "INVALID_REQUEST") ||
    (error.status === 404 && error.code === "STORE_OR_OFFER_NOT_AVAILABLE") ||
    (error.status === 409 && error.code === "CART_VERSION_OR_OPERATION_CONFLICT"));
}
// Cart draft, receipt and estimate share this bounded owner response domain.
export const customerCartResponseMaxBytes = 64 * 1024;

const ownerError = () => new DshCartError(502, "OWNER_RESPONSE_INVALID");

export function parseCustomerCart(value: unknown, expectedStore: string, expectedActor: string): CustomerCart {
  const cart = captureJsonRecord(value);
  if (!cart) throw ownerError();
  if (!exactJsonKeys(cart, ["actorId", "storeId", "version", "lines"]) ||
    cart.actorId !== expectedActor || !isIdentityActorId(expectedActor) || cart.storeId !== expectedStore || !isPublicId(expectedStore) ||
    !Number.isSafeInteger(cart.version) || (cart.version as number) < 0) throw ownerError();
  const rawLines = captureJsonArray(cart.lines, 20);
  if (!rawLines || (cart.version === 0 && rawLines.length !== 0)) throw ownerError();
  const ids = new Set<string>();
  const lines: CustomerCartLine[] = [];
  for (const raw of rawLines) {
    const line = captureJsonRecord(raw);
    if (!line) throw ownerError();
    if (!exactJsonKeys(line, ["offerId", "variantId", "name", "quantity", "previewUnitYer", "previewAvailable"]) ||
      !isPublicId(line.offerId) ||
      !isPublicId(line.variantId) ||
      typeof line.name !== "string" || line.name.trim().length === 0 ||
      Array.from(line.name).length > 160 ||
      !Number.isSafeInteger(line.quantity) || (line.quantity as number) < 1 ||
      (line.quantity as number) > 2147483647 ||
      !isDshInt64Yer(line.previewUnitYer, true) ||
      typeof line.previewAvailable !== "boolean" || (line.previewAvailable && line.previewUnitYer === "0") || ids.has(line.offerId)) throw ownerError();
    ids.add(line.offerId);
    lines.push(Object.freeze({ offerId: line.offerId, variantId: line.variantId, name: line.name,
      quantity: line.quantity as number, previewUnitYer: line.previewUnitYer, previewAvailable: line.previewAvailable }));
  }
  return Object.freeze({ actorId: expectedActor, storeId: expectedStore, version: cart.version as number, lines: Object.freeze(lines) });
}
/** Read DSH-priced merchandise amounts; not a final payable quote. */
export function parseCustomerCartMerchandiseEstimate(value: unknown, expectedStore: string, expectedActor: string,
  expectedVersion: number): CustomerCartMerchandiseEstimate {
  const estimate = captureJsonRecord(value);
  if (!estimate) throw ownerError();
  const rawLines = captureJsonArray(estimate.lines, 20);
  if (!exactJsonKeys(estimate, ["actorId", "storeId", "cartVersion", "lines", "merchandiseSubtotalYer", "checkoutReady"]) ||
    estimate.actorId !== expectedActor || !isIdentityActorId(expectedActor) || estimate.storeId !== expectedStore || !isPublicId(expectedStore) ||
    !Number.isSafeInteger(expectedVersion) || expectedVersion < 1 || estimate.cartVersion !== expectedVersion ||
    estimate.checkoutReady !== false || !rawLines || rawLines.length < 1 ||
    !isDshInt64Yer(estimate.merchandiseSubtotalYer)) {
    throw ownerError();
  }
  const seen = new Set<string>();
  let sum = 0n;

  const lines: CustomerCartMerchandiseEstimateLine[] = [];
  for (const raw of rawLines) {
    const line = captureJsonRecord(raw);
    if (!line) throw ownerError();
    if (!exactJsonKeys(line, ["offerId", "variantId", "quantity", "unitYer", "lineTotalYer"]) ||
      !isPublicId(line.offerId) || seen.has(line.offerId) ||
      !isPublicId(line.variantId) ||
      !Number.isSafeInteger(line.quantity) || (line.quantity as number) < 1 ||
      (line.quantity as number) > 2147483647 ||
      !isDshInt64Yer(line.unitYer) || !isDshInt64Yer(line.lineTotalYer)) {
      throw ownerError();
    }
    const unit = BigInt(line.unitYer);
    const subtotal = BigInt(line.lineTotalYer);
    if (unit * BigInt(line.quantity as number) !== subtotal) throw ownerError();
    sum += subtotal;
    if (sum > maxDshInt64Yer) throw ownerError();
    seen.add(line.offerId);
    lines.push(Object.freeze({ offerId: line.offerId, variantId: line.variantId, quantity: line.quantity as number,
      unitYer: line.unitYer, lineTotalYer: line.lineTotalYer }));
  }
  if (sum !== BigInt(estimate.merchandiseSubtotalYer)) throw ownerError();
  return Object.freeze({ actorId: expectedActor, storeId: expectedStore, cartVersion: expectedVersion,
    lines: Object.freeze(lines), merchandiseSubtotalYer: estimate.merchandiseSubtotalYer, checkoutReady: false });
}

/** Capture one exact, detached command before any asynchronous work. */
export function prepareCustomerCartChange(value: unknown): CustomerCartChange {
  const reject = (): never => { throw new DshCartError(400, "INVALID_REQUEST"); };
  const command = captureJsonRecord(value);
  if (!command) return reject();
  if (!exactJsonKeys(command, ["operationId", "expectedVersion", "lines"])) return reject();
  const { operationId, expectedVersion } = command;
  const input = captureJsonArray(command.lines, 20);
  if (!isDshOperationId(operationId) ||
    typeof expectedVersion !== "number" || !Number.isSafeInteger(expectedVersion) ||
    expectedVersion < 0 || expectedVersion >= Number.MAX_SAFE_INTEGER ||
    !input) return reject();
  const seen = new Set<string>();
  const lines: CustomerCartChange["lines"][number][] = [];
  for (const raw of input) {
    const item = captureJsonRecord(raw);
    if (!item || !exactJsonKeys(item, ["offerId", "quantity"])) return reject();
    const { offerId, quantity } = item;
    if (!isPublicId(offerId) || seen.has(offerId) ||
      typeof quantity !== "number" || !Number.isSafeInteger(quantity) ||
      quantity < 1 || quantity > 2147483647) return reject();
    seen.add(offerId);
    lines.push(Object.freeze({ offerId, quantity }));
  }
  Object.freeze(lines);
  return Object.freeze({ operationId, expectedVersion, lines });
}

function receiptFrom(value: unknown, storeId: string, actorId: string,
  command: CustomerCartChange): CustomerCartResult {
  const envelope = captureJsonRecord(value);
  if (!envelope) throw ownerError();
  if (!exactJsonKeys(envelope, ["cart", "replay"]) || typeof envelope.replay !== "boolean") throw ownerError();
  const cart = parseCustomerCart(envelope.cart, storeId, actorId);
  const quantities = new Map(command.lines.map(line => [line.offerId, line.quantity]));
  if (cart.version !== command.expectedVersion + 1 || cart.lines.length !== quantities.size ||
    cart.lines.some(line => quantities.get(line.offerId) !== line.quantity)) throw ownerError();
  return Object.freeze({ cart, replay: envelope.replay });
}

function pathForCart(origin: string, storeId: string, method: "GET" | "PUT" | "ESTIMATE",
  expectedVersion?: number): string {
  // The current Cart capability is explicitly limited to the admitted local
  // owner, including the Android development bridge. Keep that boundary.
  if (!isIsolatedDshOrigin(origin) || !isPublicId(storeId)) {
    throw new DshCartError(503, "OWNER_UNAVAILABLE");
  }
  const operation = method === "GET" ? dshOperations.getCurrentCustomerCart
    : method === "PUT" ? dshOperations.replaceCurrentCustomerCart
      : dshOperations.estimateCurrentCustomerCartMerchandise;
  const path = operation.path.replace("{storeID}", storeId);
  if (method !== "ESTIMATE") return path;
  if (expectedVersion === undefined || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0) {
    throw new DshCartError(400, "INVALID_REQUEST");
  }
  return path + "?expectedVersion=" + expectedVersion;
}

async function cartRequest(origin: string, bearer: string, storeId: string, expectedActor: string,
  method: "GET" | "PUT" | "ESTIMATE", signal: AbortSignal, change?: CustomerCartChange,
  expectedVersion?: number): Promise<CustomerCart | CustomerCartResult | CustomerCartMerchandiseEstimate> {
  const path = pathForCart(origin, storeId, method, expectedVersion);
  if (!isIdentityCredential(bearer) || !isIdentityActorId(expectedActor)) {
    throw new DshCartError(401, "UNAUTHORIZED");
  }
  const command = method === "PUT" ? prepareCustomerCartChange(change) : undefined;
  let body: unknown;
  try {
    // One private transport owns framing, deadlines, exact route-specific
    // rejection admission and stream cleanup. Cart keeps its larger success
    // representation budget and its existing error type for app consumers.
    const verb = method === "PUT" ? "PUT" : "GET";
    body = await privateOwnerRequest(origin, path, bearer, verb, command, signal, [200], customerCartResponseMaxBytes);
  } catch (error) {
    if (!(error instanceof DshPublicError)) {
      throw new DshCartError(502, command ? "OPERATION_RESULT_UNKNOWN" : "OWNER_RESPONSE_INVALID");
    }
    if (error.code.startsWith("DSH_ENDPOINT_")) throw new DshCartError(503, "OWNER_UNAVAILABLE");
    if ((error.status === 401 || error.status === 403) &&
      (error.code === "UNAUTHORIZED" || error.code === "UNAUTHORIZED_OR_OWNER_UNAVAILABLE")) {
      throw new DshCartError(error.status, "UNAUTHORIZED");
    }
    if (method === "ESTIMATE" && error.status === 409) {
      // Only a declared estimate conflict can reach this branch.
      throw new DshCartError(409, "ESTIMATE_NOT_AVAILABLE");
    }
    if (!command && error.status === 503) throw new DshCartError(503, "OWNER_UNAVAILABLE");
    throw new DshCartError(error.status, error.code);
  }
  if (signal.aborted) throw new DshCartError(0, command ? "OPERATION_RESULT_UNKNOWN" : "OWNER_RESPONSE_STALE");
  if (method === "ESTIMATE") return parseCustomerCartMerchandiseEstimate(body, storeId, expectedActor, expectedVersion as number);
  if (!command) return parseCustomerCart(body, storeId, expectedActor);
  try {
    return receiptFrom(body, storeId, expectedActor, command);
  } catch {
    throw new DshCartError(502, "OPERATION_RESULT_UNKNOWN");
  }
}

export function parseCustomerCartResult(value: unknown, storeId: string, actorId: string,
  change: CustomerCartChange): CustomerCartResult {
  return receiptFrom(value, storeId, actorId, prepareCustomerCartChange(change));
}

export function readCurrentCustomerCart(
  origin: string, bearer: string, storeId: string, actorId: string, signal: AbortSignal,
): Promise<CustomerCart> {
  return cartRequest(origin, bearer, storeId, actorId, "GET", signal) as Promise<CustomerCart>;
}
export function replaceCurrentCustomerCart(
  origin: string, bearer: string, storeId: string, actorId: string,
  change: CustomerCartChange, signal: AbortSignal,
): Promise<CustomerCartResult> {
  return cartRequest(origin, bearer, storeId, actorId, "PUT", signal, change) as Promise<CustomerCartResult>;
}

export function readCurrentCustomerCartMerchandiseEstimate(
  origin: string, bearer: string, storeId: string, actorId: string, expectedVersion: number, signal: AbortSignal,
): Promise<CustomerCartMerchandiseEstimate> {
  return cartRequest(origin, bearer, storeId, actorId, "ESTIMATE", signal, undefined, expectedVersion) as Promise<CustomerCartMerchandiseEstimate>;
}
