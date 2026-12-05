import { type BrowserIdentitySession, createBrowserIdentitySession, isIdentityActorId, isIdentityCredential } from "@bthwani/identity";
/** DSH owns Customer Cart drafts; neither the SDK nor UI can author price or Order truth. */
import { DshPublicError, isIsolatedDshOrigin, isPublicId } from "./client-core.ts";
import { dshOperations } from "./generated/dsh-operations.ts";
import { exactOwnerKeys, ownerList, ownerRecord } from "./owner-data.ts";
import { browserCartOwnerRequest, privateOwnerRequest } from "./private-owner-request.ts";

export interface CustomerCartLine {
  offerId: string;
  variantId: string;
  name: string;
  quantity: number;
  previewUnitYer: string;
  previewAvailable: boolean;
}
export interface CustomerCart {
  actorId: string;
  storeId: string;
  version: number;
  lines: CustomerCartLine[];
}
export interface CustomerCartChange {
  operationId: string;
  expectedVersion: number;
  lines: { offerId: string; quantity: number }[];
}
export interface CustomerCartResult {
  cart: CustomerCart;
  replay: boolean;
}
/** DSH-priced read-only merchandise subtotal. No delivery fees, order or WLT authorization. */
export interface CustomerCartMerchandiseEstimateLine {
  offerId: string;
  variantId: string;
  quantity: number;
  unitYer: string;
  lineTotalYer: string;
}
export interface CustomerCartMerchandiseEstimate {
  actorId: string;
  storeId: string;
  cartVersion: number;
  lines: CustomerCartMerchandiseEstimateLine[];
  merchandiseSubtotalYer: string;
  checkoutReady: false;
}
export class DshCartError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
    this.name = "DshCartError";
  }
}


export function isDefinitiveCustomerCartRejection(error: unknown): error is DshCartError & { status: 400 | 404 | 409 } {
  return error instanceof DshCartError && (
    (error.status === 400 && error.code === "INVALID_REQUEST") ||
    (error.status === 404 && error.code === "STORE_OR_OFFER_NOT_AVAILABLE") ||
    (error.status === 409 && error.code === "CART_VERSION_OR_OPERATION_CONFLICT"));
}
// Owner wire budget includes all twenty escaped offer identifiers.
export const customerCartCommandMaxBytes = 16 * 1024;
const operationRule = /^[A-Za-z0-9._-]{8,128}$/;
const yerRule = /^(0|[1-9][0-9]{0,18})$/;
const maxOwnerYER = 9223372036854775807n;
const ownerError = () => new DshCartError(502, "OWNER_RESPONSE_INVALID");

function cartFrom(value: unknown, expectedStore: string, expectedActor: string): CustomerCart {
  const cart = ownerRecord(value);
  if (!cart) throw ownerError();
  if (!exactOwnerKeys(cart, ["actorId", "storeId", "version", "lines"]) ||
    cart.actorId !== expectedActor || !isIdentityActorId(expectedActor) || cart.storeId !== expectedStore || !isPublicId(expectedStore) ||
    !Number.isSafeInteger(cart.version) || (cart.version as number) < 0) throw ownerError();
  const rawLines = ownerList(cart.lines, 20);
  if (!rawLines || (cart.version === 0 && rawLines.length !== 0)) throw ownerError();
  const ids = new Set<string>();
  const lines: CustomerCartLine[] = [];
  for (const raw of rawLines) {
    const line = ownerRecord(raw);
    if (!line) throw ownerError();
    if (!exactOwnerKeys(line, ["offerId", "variantId", "name", "quantity", "previewUnitYer", "previewAvailable"]) ||
      !isPublicId(line.offerId) ||
      !isPublicId(line.variantId) ||
      typeof line.name !== "string" || line.name.trim().length === 0 ||
      Array.from(line.name).length > 160 ||
      !Number.isSafeInteger(line.quantity) || (line.quantity as number) < 1 ||
      (line.quantity as number) > 2147483647 ||
      typeof line.previewUnitYer !== "string" || !yerRule.test(line.previewUnitYer) ||
      BigInt(line.previewUnitYer) > maxOwnerYER ||
      typeof line.previewAvailable !== "boolean" || (line.previewAvailable && line.previewUnitYer === "0") || ids.has(line.offerId)) throw ownerError();
    ids.add(line.offerId);
    lines.push({ offerId: line.offerId, variantId: line.variantId, name: line.name,
      quantity: line.quantity as number, previewUnitYer: line.previewUnitYer, previewAvailable: line.previewAvailable });
  }
  return { actorId: expectedActor, storeId: expectedStore, version: cart.version as number, lines };
}
function estimateFrom(value: unknown, expectedStore: string, expectedActor: string,
  expectedVersion: number): CustomerCartMerchandiseEstimate {
  const estimate = ownerRecord(value);
  if (!estimate) throw ownerError();
  const rawLines = ownerList(estimate.lines, 20);
  if (!exactOwnerKeys(estimate, ["actorId", "storeId", "cartVersion", "lines", "merchandiseSubtotalYer", "checkoutReady"]) ||
    estimate.actorId !== expectedActor || !isIdentityActorId(expectedActor) || estimate.storeId !== expectedStore || !isPublicId(expectedStore) ||
    !Number.isSafeInteger(expectedVersion) || expectedVersion < 1 || estimate.cartVersion !== expectedVersion ||
    estimate.checkoutReady !== false || !rawLines || rawLines.length < 1 ||
    typeof estimate.merchandiseSubtotalYer !== "string" || !/^[1-9][0-9]{0,18}$/.test(estimate.merchandiseSubtotalYer)) {
    throw ownerError();
  }
  const seen = new Set<string>();
  let sum = 0n;
  const max = maxOwnerYER;
  const lines: CustomerCartMerchandiseEstimateLine[] = [];
  for (const raw of rawLines) {
    const line = ownerRecord(raw);
    if (!line) throw ownerError();
    if (!exactOwnerKeys(line, ["offerId", "variantId", "quantity", "unitYer", "lineTotalYer"]) ||
      !isPublicId(line.offerId) || seen.has(line.offerId) ||
      !isPublicId(line.variantId) ||
      !Number.isSafeInteger(line.quantity) || (line.quantity as number) < 1 ||
      (line.quantity as number) > 2147483647 ||
      typeof line.unitYer !== "string" || !/^[1-9][0-9]{0,18}$/.test(line.unitYer) ||
      typeof line.lineTotalYer !== "string" || !/^[1-9][0-9]{0,18}$/.test(line.lineTotalYer)) {
      throw ownerError();
    }
    const unit = BigInt(line.unitYer);
    const subtotal = BigInt(line.lineTotalYer);
    if (unit > max || subtotal > max || unit * BigInt(line.quantity as number) !== subtotal) throw ownerError();
    sum += subtotal;
    if (sum > max) throw ownerError();
    seen.add(line.offerId);
    lines.push({ offerId: line.offerId, variantId: line.variantId, quantity: line.quantity as number,
      unitYer: line.unitYer, lineTotalYer: line.lineTotalYer });
  }
  if (sum !== BigInt(estimate.merchandiseSubtotalYer)) throw ownerError();
  return { actorId: expectedActor, storeId: expectedStore, cartVersion: expectedVersion,
    lines, merchandiseSubtotalYer: estimate.merchandiseSubtotalYer, checkoutReady: false };
}

/** Capture one exact, detached command before any asynchronous work. */
export function prepareCustomerCartChange(value: unknown): CustomerCartChange {
  const reject = (): never => { throw new DshCartError(400, "INVALID_REQUEST"); };
  const command = ownerRecord(value);
  if (!command) return reject();
  if (!exactOwnerKeys(command, ["operationId", "expectedVersion", "lines"])) return reject();
  const { operationId, expectedVersion } = command;
  const input = ownerList(command.lines, 20);
  if (typeof operationId !== "string" || !operationRule.test(operationId) ||
    typeof expectedVersion !== "number" || !Number.isSafeInteger(expectedVersion) ||
    expectedVersion < 0 || expectedVersion >= Number.MAX_SAFE_INTEGER ||
    !input) return reject();
  const seen = new Set<string>();
  const lines: CustomerCartChange["lines"] = [];
  for (const raw of input) {
    const item = ownerRecord(raw);
    if (!item || !exactOwnerKeys(item, ["offerId", "quantity"])) return reject();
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
  const envelope = ownerRecord(value);
  if (!envelope) throw ownerError();
  if (!exactOwnerKeys(envelope, ["cart", "replay"]) || typeof envelope.replay !== "boolean") throw ownerError();
  const cart = cartFrom(envelope.cart, storeId, actorId);
  const quantities = new Map(command.lines.map(line => [line.offerId, line.quantity]));
  if (cart.version !== command.expectedVersion + 1 || cart.lines.length !== quantities.size ||
    cart.lines.some(line => quantities.get(line.offerId) !== line.quantity)) throw ownerError();
  return { cart, replay: envelope.replay };
}

function pathForCart(origin: string, storeId: string, method: "GET" | "PUT" | "ESTIMATE",
  expectedVersion?: number, browser = false): string {
  // The current Cart capability is explicitly limited to the admitted local
  // owner, including the Android development bridge. Keep that boundary.
  if ((!browser && !isIsolatedDshOrigin(origin)) || !isPublicId(storeId)) {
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
  expectedVersion?: number, browser = false): Promise<CustomerCart | CustomerCartResult | CustomerCartMerchandiseEstimate> {
  const path = pathForCart(origin, storeId, method, expectedVersion, browser);
  if ((!browser && !isIdentityCredential(bearer)) || !isIdentityActorId(expectedActor)) {
    throw new DshCartError(401, "UNAUTHORIZED");
  }
  const command = method === "PUT" ? prepareCustomerCartChange(change) : undefined;
  let body: unknown;
  try {
    // One private transport owns framing, deadlines, exact route-specific
    // rejection admission and stream cleanup. Cart keeps its larger success
    // representation budget and its existing error type for app consumers.
    const verb = method === "PUT" ? "PUT" : "GET";
    body = browser
      ? await browserCartOwnerRequest(origin, path, bearer, verb, command, signal, 65536)
      : await privateOwnerRequest(origin, path, bearer, verb, command, signal, [200], 65536);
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
  if (method === "ESTIMATE") return estimateFrom(body, storeId, expectedActor, expectedVersion as number);
  if (!command) return cartFrom(body, storeId, expectedActor);
  try {
    return receiptFrom(body, storeId, expectedActor, command);
  } catch {
    throw new DshCartError(502, "OPERATION_RESULT_UNKNOWN");
  }
}

export function parseCustomerCart(value: unknown, storeId: string, actorId: string): CustomerCart {
  return cartFrom(value, storeId, actorId);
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

/** Read DSH's current per-line merchandise amounts; NOT a final payable quote. */
export function parseCustomerCartMerchandiseEstimate(value: unknown, storeId: string, actorId: string,
  expectedVersion: number): CustomerCartMerchandiseEstimate {
  return estimateFrom(value, storeId, actorId, expectedVersion);
}
export function readCurrentCustomerCartMerchandiseEstimate(
  origin: string, bearer: string, storeId: string, actorId: string, expectedVersion: number, signal: AbortSignal,
): Promise<CustomerCartMerchandiseEstimate> {
  return cartRequest(origin, bearer, storeId, actorId, "ESTIMATE", signal, undefined, expectedVersion) as Promise<CustomerCartMerchandiseEstimate>;
}

export function createBrowserCustomerCart(identityOrigin: string, origin: string, session: BrowserIdentitySession) {
  const identity = createBrowserIdentitySession(identityOrigin, "customer");
  return {
    async read(store: string, signal: AbortSignal) {
      const { grant } = await identity.authorizeCart(signal, session, "getCurrentCustomerCart");
      return cartRequest(origin, grant, store, session.actorId, "GET", signal, undefined, undefined, true) as Promise<CustomerCart>;
    },
    async estimate(store: string, version: number, signal: AbortSignal) {
      const { grant } = await identity.authorizeCart(signal, session, "estimateCurrentCustomerCartMerchandise");
      return cartRequest(origin, grant, store, session.actorId, "ESTIMATE", signal, undefined, version, true) as Promise<CustomerCartMerchandiseEstimate>;
    },
    async replace(store: string, change: CustomerCartChange, signal: AbortSignal, dispatch: () => void) {
      const { grant } = await identity.authorizeCart(signal, session, "replaceCurrentCustomerCart");
      signal.throwIfAborted();
      dispatch();
      return cartRequest(origin, grant, store, session.actorId, "PUT", signal, change, undefined, true) as Promise<CustomerCartResult>;
    },
  };
}
