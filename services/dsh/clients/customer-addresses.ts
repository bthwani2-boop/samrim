import { captureJsonArray, captureJsonRecord, exactJsonKeys } from "@bthwani/http-json";
import { isIdentityActorId, isIdentityCredential } from "@bthwani/identity";
import { isAdvisoryDistanceFee } from "./delivery-fee.ts";
import { dshOperations } from "./generated/dsh-operations.ts";
import { DshPublicError } from "./owner-error.ts";
import { privateOwnerRequest } from "./private-owner-request.ts";
import { isPublicId, trimOwnerWhitespace } from "./wire-values.ts";

export type CustomerAddress = Readonly<{
  id: string;
  cityId: string;
  label: string;
  details: string;
  latitude: number;
  longitude: number;
  version: number;
}>;
export type CustomerAddressChange = Readonly<Omit<CustomerAddress, "id" | "version"> & { expectedVersion: number }>;
export type CustomerAddressPage = Readonly<{ actorId: string; items: readonly CustomerAddress[]; nextCursor?: string }>;
export type CustomerAddressRead = Readonly<{ actorId: string; address: CustomerAddress }>;
export type CustomerAddressResult = Readonly<{ actorId: string; address: CustomerAddress; replay: boolean }>;
export type DistanceFeeEstimate = Readonly<{ policyVersion: number; distanceMetres: number; feeYer: string }>;
export type DeliveryServiceability = Readonly<{
  actorId: string;
  storeId: string;
  addressId: string;
  status: "SERVICEABLE" | "UNSERVICEABLE" | "UNAVAILABLE";
  distanceFeeEstimate?: DistanceFeeEstimate;
  evidence?: Readonly<{
    storeCityId: string;
    addressCityId: string;
    addressVersion: number;
    policyVersion: number;
    radiusMetres: number;
    distanceMetres: number;
  }>;
}>;

const idRule = /^addr-[a-f0-9]{32}$/;
const pageLimit = 20;
// Twenty records may each contain 380 supplementary scalars, escaped as
// twelve JSON bytes per scalar, plus bounded IDs and the remaining fields.
export const customerAddressPageMaxBytes = 128 * 1024;
const changeKeys = ["cityId", "label", "details", "latitude", "longitude", "expectedVersion"] as const;
const addressKeys = ["id", "cityId", "label", "details", "latitude", "longitude", "version"] as const;

export function isCustomerAddressId(value: unknown): value is string {
  return typeof value === "string" && idRule.test(value);
}
function coordinate(value: unknown, max: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= max;
}
function integer(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}
function normalizedText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string" || /\p{Cs}/u.test(value)) return undefined;
  // The Go owner trims Unicode White_Space before bounding its rune count.
  const text = trimOwnerWhitespace(value);
  return text.length > 0 && [...text].length <= max && !/\p{Cc}/u.test(text) ? text : undefined;
}
function canonicalText(value: unknown, max: number): value is string {
  return typeof value === "string" && normalizedText(value, max) === value;
}
export function normalizeCustomerAddressChange(raw: unknown): CustomerAddressChange | undefined {
  const value = captureJsonRecord(raw);
  if (!value || !exactJsonKeys(value, changeKeys)) return undefined;
  const { cityId, label, details, latitude, longitude, expectedVersion } = value;
  const canonicalLabel = normalizedText(label, 80);
  const canonicalDetails = normalizedText(details, 300);
  if (!isPublicId(cityId) || canonicalLabel === undefined || canonicalDetails === undefined ||
    !coordinate(latitude, 90) || !coordinate(longitude, 180) || !integer(expectedVersion, 0, Number.MAX_SAFE_INTEGER - 1)) {
    return undefined;
  }
  return Object.freeze({ cityId, label: canonicalLabel, details: canonicalDetails, latitude, longitude, expectedVersion });
}
export function validCustomerAddressChange(value: unknown): value is CustomerAddressChange {
  return normalizeCustomerAddressChange(value) !== undefined;
}
function addressFrom(raw: unknown): CustomerAddress | undefined {
  const value = captureJsonRecord(raw);
  if (!value || !exactJsonKeys(value, addressKeys)) return undefined;
  const { id, cityId, label, details, latitude, longitude, version } = value;
  if (!isCustomerAddressId(id) || !isPublicId(cityId) || !canonicalText(label, 80) || !canonicalText(details, 300) ||
    !coordinate(latitude, 90) || !coordinate(longitude, 180) || !integer(version, 1)) return undefined;
  return Object.freeze({ id, cityId, label, details, latitude, longitude, version });
}
function invalidResponse(): never {
  throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
}
function unknownResult(): never {
  throw new DshPublicError(502, "OPERATION_RESULT_UNKNOWN");
}
function requireContext(bearer: string, actor: string): void {
  if (!isIdentityCredential(bearer) || !isIdentityActorId(actor)) {
    throw new DshPublicError(401, "UNAUTHENTICATED");
  }
}
function requireRequest(valid: boolean): void {
  if (!valid) throw new DshPublicError(400, "INVALID_REQUEST");
}
function ensureCurrent(signal: AbortSignal | undefined, mutating = false): void {
  if (signal?.aborted) throw new DshPublicError(0, mutating ? "OPERATION_RESULT_UNKNOWN" : "OWNER_RESPONSE_STALE");
}

export function parseCustomerAddressPage(raw: unknown, actor: string, after = ""): CustomerAddressPage {
  const value = captureJsonRecord(raw);
  if (!isIdentityActorId(actor) || (after !== "" && !isCustomerAddressId(after)) || !value) invalidResponse();
  const hasCursor = Object.hasOwn(value, "nextCursor");
  if (!exactJsonKeys(value, hasCursor ? ["actorId", "items", "nextCursor"] : ["actorId", "items"]) ||
    value.actorId !== actor) invalidResponse();
  const rows = captureJsonArray(value.items, pageLimit);
  if (!rows) invalidResponse();
  const items: CustomerAddress[] = [];
  let previous = after;
  for (const raw of rows) {
    const item = addressFrom(raw);
    if (!item || item.id <= previous) invalidResponse();
    items.push(item);
    previous = item.id;
  }
  if (hasCursor && (items.length !== pageLimit || value.nextCursor !== previous)) invalidResponse();
  // The admitted address facts, page membership and cursor belong to one
  // immutable owner projection. Consumers may accumulate a separate view.
  return Object.freeze({ actorId: actor, items: Object.freeze(items), ...(hasCursor ? { nextCursor: previous } : {}) });
}
export function parseCustomerAddress(raw: unknown, actor: string, id: string): CustomerAddressRead {
  const value = captureJsonRecord(raw);
  if (!isIdentityActorId(actor) || !isCustomerAddressId(id) ||
    !value || !exactJsonKeys(value, ["actorId", "address"]) || value.actorId !== actor) invalidResponse();
  const address = addressFrom(value.address);
  if (!address || address.id !== id) invalidResponse();
  return Object.freeze({ actorId: actor, address });
}
function matchingAddress(value: unknown, id: string, change: CustomerAddressChange): CustomerAddress | undefined {
  const command = normalizeCustomerAddressChange(change);
  const address = addressFrom(value);
  if (!command || !address || !isCustomerAddressId(id) || address.id !== id ||
    address.version !== command.expectedVersion + 1 || address.cityId !== command.cityId ||
    address.label !== command.label || address.details !== command.details ||
    address.latitude !== command.latitude || address.longitude !== command.longitude) return undefined;
  return address;
}
export function matchesCustomerAddressChange(value: unknown, id: string, change: CustomerAddressChange): value is CustomerAddress {
  return matchingAddress(value, id, change) !== undefined;
}
export function parseCustomerAddressResult(raw: unknown, actor: string, id: string, change: CustomerAddressChange): CustomerAddressResult {
  const value = captureJsonRecord(raw);
  if (!isIdentityActorId(actor) || !isCustomerAddressId(id) ||
    !value || !exactJsonKeys(value, ["actorId", "address", "replay"]) || value.actorId !== actor ||
    typeof value.replay !== "boolean") unknownResult();
  const address = matchingAddress(value.address, id, change);
  if (!address) unknownResult();
  return Object.freeze({ actorId: actor, address, replay: value.replay });
}
export async function listCustomerAddresses(origin: string, bearer: string, actor: string, after?: string, signal?: AbortSignal) {
  requireContext(bearer, actor);
  requireRequest(after === undefined || isCustomerAddressId(after));
  const operation = dshOperations.listCurrentCustomerAddresses;
  const path = after === undefined ? operation.path : operation.path + "?after=" + after;
  const value = await privateOwnerRequest(origin, path, bearer, operation.method, undefined, signal, [200], customerAddressPageMaxBytes);
  ensureCurrent(signal);
  return parseCustomerAddressPage(value, actor, after);
}
export async function getCustomerAddress(origin: string, bearer: string, actor: string, id: string, signal?: AbortSignal) {
  requireContext(bearer, actor);
  requireRequest(isCustomerAddressId(id));
  const operation = dshOperations.getCurrentCustomerAddress;
  const value = await privateOwnerRequest(origin, operation.path.replace("{addressID}", id), bearer, operation.method, undefined, signal);
  ensureCurrent(signal);
  return parseCustomerAddress(value, actor, id);
}
export async function saveCustomerAddress(origin: string, bearer: string, actor: string, id: string, change: CustomerAddressChange, signal?: AbortSignal) {
  requireContext(bearer, actor);
  const command = normalizeCustomerAddressChange(change);
  if (!isCustomerAddressId(id) || !command) throw new DshPublicError(400, "INVALID_REQUEST");
  const operation = dshOperations.saveCurrentCustomerAddress;
  const value = await privateOwnerRequest(origin, operation.path.replace("{addressID}", id), bearer, operation.method, command, signal);
  ensureCurrent(signal, true);
  return parseCustomerAddressResult(value, actor, id, command);
}
export function parseDistanceFeeEstimate(raw: unknown, delivery?: DeliveryServiceability): DistanceFeeEstimate {
  const evidence = delivery?.evidence;
  const value = captureJsonRecord(raw);
  if (!value || !exactJsonKeys(value, ["policyVersion", "distanceMetres", "feeYer"]) ||
    delivery?.status !== "SERVICEABLE" || !evidence) invalidResponse();
  const { policyVersion, distanceMetres, feeYer } = value;
  if (policyVersion !== evidence.policyVersion || !integer(distanceMetres, 0, evidence.radiusMetres) ||
    distanceMetres !== Math.round(evidence.distanceMetres) ||
    !isAdvisoryDistanceFee(feeYer, distanceMetres)) invalidResponse();
  return Object.freeze({ policyVersion, distanceMetres, feeYer });
}

export function parseDeliveryServiceability(raw: unknown, actor: string, store: string, address: string): DeliveryServiceability {
  const value = captureJsonRecord(raw);
  if (!isIdentityActorId(actor) || !isPublicId(store) || !isCustomerAddressId(address) || !value) invalidResponse();
  const hasEvidence = Object.hasOwn(value, "evidence");
  const hasFee = Object.hasOwn(value, "distanceFeeEstimate");
  const keys = ["actorId", "storeId", "addressId", "status"];
  if (hasEvidence) keys.push("evidence");
  if (hasFee) keys.push("distanceFeeEstimate");
  if (!exactJsonKeys(value, keys) ||
    value.actorId !== actor || value.storeId !== store || value.addressId !== address) invalidResponse();
  if (value.status === "UNAVAILABLE") {
    if (hasEvidence || hasFee) invalidResponse();
    return Object.freeze({ actorId: actor, storeId: store, addressId: address, status: value.status });
  }
  if (!hasEvidence || (value.status !== "SERVICEABLE" && value.status !== "UNSERVICEABLE")) invalidResponse();
  const evidence = captureJsonRecord(value.evidence);
  if (!evidence || !exactJsonKeys(evidence, ["storeCityId", "addressCityId", "addressVersion", "policyVersion", "radiusMetres", "distanceMetres"]) ||
    !isPublicId(evidence.storeCityId) || !isPublicId(evidence.addressCityId) ||
    !integer(evidence.addressVersion, 1) || !integer(evidence.policyVersion, 1) || !integer(evidence.radiusMetres, 1, 2147483647) ||
    typeof evidence.distanceMetres !== "number" || !Number.isFinite(evidence.distanceMetres) || evidence.distanceMetres < 0) invalidResponse();
  const serviceable = evidence.storeCityId === evidence.addressCityId && evidence.distanceMetres <= evidence.radiusMetres;
  if (serviceable !== (value.status === "SERVICEABLE")) invalidResponse();
  const delivery: DeliveryServiceability = {
    actorId: actor, storeId: store, addressId: address, status: value.status,
    evidence: Object.freeze({
      storeCityId: evidence.storeCityId, addressCityId: evidence.addressCityId,
      addressVersion: evidence.addressVersion, policyVersion: evidence.policyVersion,
      radiusMetres: evidence.radiusMetres, distanceMetres: evidence.distanceMetres,
    }),
  };
  return Object.freeze(hasFee ? { ...delivery, distanceFeeEstimate: parseDistanceFeeEstimate(value.distanceFeeEstimate, delivery) } : delivery);
}
export async function evaluateDeliveryServiceability(origin: string, bearer: string, actor: string, store: string, address: string, signal?: AbortSignal) {
  requireContext(bearer, actor);
  requireRequest(isPublicId(store) && isCustomerAddressId(address));
  const operation = dshOperations.evaluateCurrentCustomerDeliveryAddress;
  const path = operation.path.replace("{storeID}", store) + "?addressId=" + address;
  const value = await privateOwnerRequest(origin, path, bearer, operation.method, undefined, signal);
  ensureCurrent(signal);
  return parseDeliveryServiceability(value, actor, store, address);
}
