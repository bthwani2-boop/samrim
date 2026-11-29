import { DshPublicError, validOwnerActorId } from "./client-core.ts";
import { dshOperations } from "./generated/dsh-operations.ts";
import { privateOwnerRequest } from "./private-owner-request.ts";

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
export type CustomerAddressPage = Readonly<{ actorId: string; items: CustomerAddress[]; nextCursor?: string }>;
export type CustomerAddressRead = Readonly<{ actorId: string; address: CustomerAddress }>;
export type CustomerAddressResult = Readonly<{ actorId: string; address: CustomerAddress; replay: boolean }>;
export type DeliveryServiceability = Readonly<{
  actorId: string;
  storeId: string;
  addressId: string;
  status: "SERVICEABLE" | "UNSERVICEABLE" | "UNAVAILABLE";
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
const resourceRule = /^[a-z0-9-]{1,64}$/;
const bearerRule = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const pageLimit = 20;
const changeKeys = ["cityId", "label", "details", "latitude", "longitude", "expectedVersion"] as const;
const addressKeys = ["id", "cityId", "label", "details", "latitude", "longitude", "version"] as const;

// Admit only data fields. Do not execute getters, inherited serializers or
// hidden members while constructing an immutable owner-bound projection.
function record(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
function exact(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  try {
    if (!record(value)) return false;
    const fields = Object.getOwnPropertyDescriptors(value);
    return Reflect.ownKeys(fields).length === keys.length && keys.every(key =>
      Object.hasOwn(fields, key) && fields[key]?.enumerable === true && Object.hasOwn(fields[key], "value"));
  } catch { return false; }
}
function resource(value: unknown): value is string {
  return typeof value === "string" && resourceRule.test(value);
}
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
  const text = value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
  return text.length > 0 && [...text].length <= max && !/\p{Cc}/u.test(text) ? text : undefined;
}
function canonicalText(value: unknown, max: number): value is string {
  return typeof value === "string" && normalizedText(value, max) === value;
}
export function normalizeCustomerAddressChange(value: unknown): CustomerAddressChange | undefined {
  if (!exact(value, changeKeys)) return undefined;
  const { cityId, label, details, latitude, longitude, expectedVersion } = value;
  const canonicalLabel = normalizedText(label, 80);
  const canonicalDetails = normalizedText(details, 300);
  if (!resource(cityId) || canonicalLabel === undefined || canonicalDetails === undefined ||
    !coordinate(latitude, 90) || !coordinate(longitude, 180) || !integer(expectedVersion, 0, Number.MAX_SAFE_INTEGER - 1)) {
    return undefined;
  }
  return { cityId, label: canonicalLabel, details: canonicalDetails, latitude, longitude, expectedVersion };
}
export function validCustomerAddressChange(value: unknown): value is CustomerAddressChange {
  return normalizeCustomerAddressChange(value) !== undefined;
}
function addressFrom(value: unknown): CustomerAddress | undefined {
  if (!exact(value, addressKeys)) return undefined;
  const { id, cityId, label, details, latitude, longitude, version } = value;
  if (!isCustomerAddressId(id) || !resource(cityId) || !canonicalText(label, 80) || !canonicalText(details, 300) ||
    !coordinate(latitude, 90) || !coordinate(longitude, 180) || !integer(version, 1)) return undefined;
  return { id, cityId, label, details, latitude, longitude, version };
}
function invalidResponse(): never {
  throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
}
function unknownResult(): never {
  throw new DshPublicError(502, "OPERATION_RESULT_UNKNOWN");
}
function requireContext(bearer: string, actor: string): void {
  if (typeof bearer !== "string" || !bearerRule.test(bearer) || !validOwnerActorId(actor)) {
    throw new DshPublicError(401, "UNAUTHENTICATED");
  }
}
function requireRequest(valid: boolean): void {
  if (!valid) throw new DshPublicError(400, "INVALID_REQUEST");
}
function ensureCurrent(signal: AbortSignal | undefined, mutating = false): void {
  if (signal?.aborted) throw new DshPublicError(0, mutating ? "OPERATION_RESULT_UNKNOWN" : "OWNER_RESPONSE_STALE");
}

export function parseCustomerAddressPage(value: unknown, actor: string, after = ""): CustomerAddressPage {
  if (!validOwnerActorId(actor) || (after !== "" && !isCustomerAddressId(after)) || !record(value)) invalidResponse();
  const hasCursor = Object.hasOwn(value, "nextCursor");
  if (!exact(value, hasCursor ? ["actorId", "items", "nextCursor"] : ["actorId", "items"]) ||
    value.actorId !== actor || !Array.isArray(value.items) || value.items.length > pageLimit) invalidResponse();
  const items: CustomerAddress[] = [];
  let previous = after;
  for (const raw of value.items) {
    const item = addressFrom(raw);
    if (!item || item.id <= previous) invalidResponse();
    items.push(item);
    previous = item.id;
  }
  if (!hasCursor) return { actorId: actor, items };
  if (items.length !== pageLimit || value.nextCursor !== previous) invalidResponse();
  return { actorId: actor, items, nextCursor: previous };
}
export function parseCustomerAddress(value: unknown, actor: string, id: string): CustomerAddressRead {
  if (!validOwnerActorId(actor) || !isCustomerAddressId(id) ||
    !exact(value, ["actorId", "address"]) || value.actorId !== actor) invalidResponse();
  const address = addressFrom(value.address);
  if (!address || address.id !== id) invalidResponse();
  return { actorId: actor, address };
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
export function parseCustomerAddressResult(value: unknown, actor: string, id: string, change: CustomerAddressChange): CustomerAddressResult {
  if (!validOwnerActorId(actor) || !isCustomerAddressId(id) ||
    !exact(value, ["actorId", "address", "replay"]) || value.actorId !== actor ||
    typeof value.replay !== "boolean") unknownResult();
  const address = matchingAddress(value.address, id, change);
  if (!address) unknownResult();
  return { actorId: actor, address, replay: value.replay };
}
export async function listCustomerAddresses(origin: string, bearer: string, actor: string, after?: string, signal?: AbortSignal) {
  requireContext(bearer, actor);
  requireRequest(after === undefined || isCustomerAddressId(after));
  const operation = dshOperations.listCurrentCustomerAddresses;
  const path = after === undefined ? operation.path : operation.path + "?after=" + after;
  const value = await privateOwnerRequest(origin, path, bearer, operation.method, undefined, signal);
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
export function parseDeliveryServiceability(value: unknown, actor: string, store: string, address: string): DeliveryServiceability {
  if (!validOwnerActorId(actor) || !resource(store) || !isCustomerAddressId(address) || !record(value)) invalidResponse();
  const hasEvidence = Object.hasOwn(value, "evidence");
  if (!exact(value, hasEvidence ? ["actorId", "storeId", "addressId", "status", "evidence"] : ["actorId", "storeId", "addressId", "status"]) ||
    value.actorId !== actor || value.storeId !== store || value.addressId !== address) invalidResponse();
  if (value.status === "UNAVAILABLE") {
    if (hasEvidence) invalidResponse();
    return { actorId: actor, storeId: store, addressId: address, status: value.status };
  }
  if (!hasEvidence || (value.status !== "SERVICEABLE" && value.status !== "UNSERVICEABLE")) invalidResponse();
  const evidence = value.evidence;
  if (!exact(evidence, ["storeCityId", "addressCityId", "addressVersion", "policyVersion", "radiusMetres", "distanceMetres"]) ||
    !resource(evidence.storeCityId) || !resource(evidence.addressCityId) ||
    !integer(evidence.addressVersion, 1) || !integer(evidence.policyVersion, 1) || !integer(evidence.radiusMetres, 1, 2147483647) ||
    typeof evidence.distanceMetres !== "number" || !Number.isFinite(evidence.distanceMetres) || evidence.distanceMetres < 0) invalidResponse();
  const serviceable = evidence.storeCityId === evidence.addressCityId && evidence.distanceMetres <= evidence.radiusMetres;
  if (serviceable !== (value.status === "SERVICEABLE")) invalidResponse();
  return {
    actorId: actor, storeId: store, addressId: address, status: value.status,
    evidence: {
      storeCityId: evidence.storeCityId, addressCityId: evidence.addressCityId,
      addressVersion: evidence.addressVersion, policyVersion: evidence.policyVersion,
      radiusMetres: evidence.radiusMetres, distanceMetres: evidence.distanceMetres,
    },
  };
}
export async function evaluateDeliveryServiceability(origin: string, bearer: string, actor: string, store: string, address: string, signal?: AbortSignal) {
  requireContext(bearer, actor);
  requireRequest(resource(store) && isCustomerAddressId(address));
  const operation = dshOperations.evaluateCurrentCustomerDeliveryAddress;
  const path = operation.path.replace("{storeID}", store) + "?addressId=" + address;
  const value = await privateOwnerRequest(origin, path, bearer, operation.method, undefined, signal);
  ensureCurrent(signal);
  return parseDeliveryServiceability(value, actor, store, address);
}
