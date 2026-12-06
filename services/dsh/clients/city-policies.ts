import { captureJsonArray, captureJsonRecord, exactJsonKeys } from "@bthwani/http-json";
import { type BrowserIdentitySession, isIdentityActorId } from "@bthwani/identity";
import { DshPublicError } from "./owner-error.ts";
import { isAdvisoryDistanceFee } from "./delivery-fee.ts";
import { isDateTime } from "./owner-datetime.ts";
import { isDshOperationId, isDshSafeVersionCursor, isPublicId, trimOwnerWhitespace } from "./wire-values.ts";
import { dshOperations } from "./generated/dsh-operations.ts";
import { type OperatorStoreRegistrationChange, prepareRegistrationPolicyRead, prepareRegistrationPolicyWrite, type StoreRegistrationRelation } from "./operator-store-registration-policy.ts";
import { prepareRegistrationPolicyHistory } from "./operator-store-registration-policy-history.ts";
import { createBrowserDshAccess, privateOwnerRequest } from "./private-owner-request.ts";

// All city policies share one command admission and response handoff.
// The submitted snapshot is detached from caller-owned arrays and objects.
// Owner-normalized text follows Go strings.TrimSpace, not JavaScript trim.
function integer(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}
function reasonValid(value: unknown, controlsForbidden = false): value is string {
  if (typeof value !== "string" || /\p{Cs}/u.test(value) || [...value].length > 300) return false;
  const normalized = trimOwnerWhitespace(value);
  return normalized.length > 0 && (!controlsForbidden || !/\p{Cc}/u.test(normalized));
}
function invalid(): never { throw new DshPublicError(400, "INVALID_OPERATIONAL_CHANGE"); }
function invalidOwner(): never { throw new DshPublicError(502, "OWNER_RESPONSE_INVALID"); }
function unknownResult(): never { throw new DshPublicError(502, "OPERATION_RESULT_UNKNOWN"); }
type CityOperation = "getCityStoreOperationalPolicy" | "replaceCityStoreOperationalPolicy" | "listCityStoreOperationalPolicyHistory" |
  "getCityDeliveryPolicy" | "previewCityDeliveryPolicy" | "replaceCityDeliveryPolicy" | "getCityFulfillmentPolicy" | "replaceCityFulfillmentPolicy";
type PolicyOperation = CityOperation | "getOperatorStoreRegistrationPolicy" | "changeOperatorStoreRegistrationPolicy" | "listOperatorStoreRegistrationPolicyHistory";
type PolicyRequest<T> = { operation: PolicyOperation; path: string; change?: unknown; limit?: number; admit: (value: unknown, signal?: AbortSignal) => T };
async function nativePolicy<T>(origin:string,bearer:string,signal:AbortSignal|undefined,request:PolicyRequest<T>):Promise<T>{
  const value=await privateOwnerRequest(origin,request.path,bearer,dshOperations[request.operation].method,request.change,signal,[200],request.limit);
  return request.admit(value,signal);
}
function cityPath(operation: CityOperation, city: string, relation?: CityFulfillmentRelation): string {
  const path = dshOperations[operation].path.replace("{cityID}", encodeURIComponent(city));
  return relation === undefined ? path : path.replace("{relation}", relation);
}
function envelope(input: unknown): { policy: unknown; replay: boolean } | undefined {
  const value = captureJsonRecord(input, ["policy", "replay"]);
  return value && typeof value.replay === "boolean" ? { policy: value.policy, replay: value.replay } : undefined;
}
// Reads fail stale independently of transport; writes retain unknown outcome.
function admitRead<T>(value: unknown, parse: (value: unknown) => T | undefined, signal?: AbortSignal): T {
  if (signal?.aborted) throw new DshPublicError(0, "OWNER_RESPONSE_STALE");
  const result = parse(value);
  if (signal?.aborted) throw new DshPublicError(0, "OWNER_RESPONSE_STALE");
  if (result === undefined) invalidOwner();
  return result;
}
function admitWrite<T>(value: unknown, parse: (value: unknown) => T | undefined, signal?: AbortSignal): T {
  if (signal?.aborted) throw new DshPublicError(0, "OPERATION_RESULT_UNKNOWN");
  const result = parse(value);
  if (signal?.aborted || result === undefined) unknownResult();
  return result;
}
export interface CityStoreOperationalPolicy {
  cityId: string;
  version: number;
  maxPauseSeconds: number;
  maxPreparationMinutes: number;
  changedByActor: string;
  changeReason: string;
  updatedAt: string;
}
export type CityStoreOperationalPolicyState = CityStoreOperationalPolicy | { cityId: string; version: 0 };
export interface CityStoreOperationalPolicyChange {
  operationId: string;
  expectedVersion: number;
  maxPauseSeconds: number;
  maxPreparationMinutes: number;
  reason: string;
}
export interface CityStoreOperationalPolicyResult {
  policy: CityStoreOperationalPolicy;
  replay: boolean;
}
export interface CityStoreOperationalPolicyHistoryPage {
  cityId: string;
  entries: CityStoreOperationalPolicy[];
  nextBeforeVersion?: string;
}

const operationalFields = ["cityId", "version", "maxPauseSeconds", "maxPreparationMinutes", "changedByActor", "changeReason", "updatedAt"];
function operationalPolicy(value: Record<string, unknown>, city: string): CityStoreOperationalPolicy | undefined {
  if (!isPublicId(city) || !exactJsonKeys(value, operationalFields) || value.cityId !== city || !integer(value.version, 1) ||
    !integer(value.maxPauseSeconds, 0, 31536000) || !integer(value.maxPreparationMinutes, 0, 1440) ||
    !isIdentityActorId(value.changedByActor) || !reasonValid(value.changeReason) || trimOwnerWhitespace(value.changeReason) !== value.changeReason ||
    !isDateTime(value.updatedAt)) return undefined;
  return { cityId: city, version: value.version, maxPauseSeconds: value.maxPauseSeconds, maxPreparationMinutes: value.maxPreparationMinutes,
    changedByActor: value.changedByActor, changeReason: value.changeReason as string, updatedAt: value.updatedAt };
}
function operationalState(input: unknown, city: string): CityStoreOperationalPolicyState | undefined {
  const value = captureJsonRecord(input);
  if (!value) return undefined;
  if (isPublicId(city) && exactJsonKeys(value, ["cityId", "version"]) && value.cityId === city && value.version === 0) return { cityId: city, version: 0 };
  return operationalPolicy(value, city);
}
export function isCityStoreOperationalPolicy(input: unknown, city: string): input is CityStoreOperationalPolicy {
  const value = captureJsonRecord(input, operationalFields);
  return value !== undefined && operationalPolicy(value, city) !== undefined;
}
export function isCityStoreOperationalPolicyState(input: unknown, city: string): input is CityStoreOperationalPolicyState {
  return operationalState(input, city) !== undefined;
}
function storeSubmission(value: unknown): Readonly<CityStoreOperationalPolicyChange> | null {
  const input = captureJsonRecord(value, ["operationId", "expectedVersion", "maxPauseSeconds", "maxPreparationMinutes", "reason"]);
  if (!input) return null;
  const { operationId, expectedVersion, maxPauseSeconds, maxPreparationMinutes, reason } = input;
  if (!isDshOperationId(operationId) || !integer(expectedVersion, 0, Number.MAX_SAFE_INTEGER - 1) ||
      !integer(maxPauseSeconds, 0, 31536000) || !integer(maxPreparationMinutes, 0, 1440) || !reasonValid(reason)) return null;
  return Object.freeze({ operationId, expectedVersion, maxPauseSeconds, maxPreparationMinutes, reason });
}
export function prepareCityStoreOperationalPolicyChange(value: unknown): Readonly<CityStoreOperationalPolicyChange> {
  const submitted = storeSubmission(value);
  if (!submitted) invalid();
  return submitted;
}
export function matchesCityStoreOperationalPolicyChange(
  policy: CityStoreOperationalPolicy, change: CityStoreOperationalPolicyChange, actorId?: string,
): boolean {
  return policy.version === change.expectedVersion + 1 &&
    policy.maxPauseSeconds === change.maxPauseSeconds &&
    policy.maxPreparationMinutes === change.maxPreparationMinutes &&
    policy.changeReason === trimOwnerWhitespace(change.reason) &&
    (actorId === undefined || policy.changedByActor === actorId);
}
function prepareOperationalRead(cityId:string):PolicyRequest<CityStoreOperationalPolicyState>{
  if (!isPublicId(cityId)) throw new DshPublicError(0,"CITY_ID_INVALID");
  const operation="getCityStoreOperationalPolicy";
  return {operation,path:cityPath(operation,cityId),admit:(value,signal)=>admitRead(value,body=>operationalState(body,cityId),signal)};
}
function prepareOperationalWrite(cityId:string,change:CityStoreOperationalPolicyChange,actorId?:string):PolicyRequest<CityStoreOperationalPolicyResult>{
  if (!isPublicId(cityId)) throw new DshPublicError(0,"CITY_ID_INVALID");
  const operation="replaceCityStoreOperationalPolicy",submitted=prepareCityStoreOperationalPolicyChange(change);
  return {operation,path:cityPath(operation,cityId),change:submitted,
    admit:(value,signal)=>admitWrite(value,body=>{
      const receipt=envelope(body), fields=captureJsonRecord(receipt?.policy,operationalFields);
      const policy=fields&&operationalPolicy(fields,cityId);
      return receipt&&policy&&matchesCityStoreOperationalPolicyChange(policy,submitted,actorId) ? {policy,replay:receipt.replay} : undefined;
    },signal)};
}
export async function getCityStoreOperationalPolicy(baseUrl:string,cityID:string,bearer:string,signal?:AbortSignal):Promise<CityStoreOperationalPolicyState>{
  return nativePolicy(baseUrl,bearer,signal,prepareOperationalRead(cityID));
}
/** Retain the same operation identity after an unknown result. */
export async function replaceCityStoreOperationalPolicy(baseUrl:string,cityID:string,bearer:string,change:CityStoreOperationalPolicyChange,signal?:AbortSignal):Promise<CityStoreOperationalPolicyResult>{
  return nativePolicy(baseUrl,bearer,signal,prepareOperationalWrite(cityID,change));
}
function operationalHistory(input: unknown, cityId: string, limit: number, beforeVersion?: string): CityStoreOperationalPolicyHistoryPage | undefined {
  if (!isPublicId(cityId) || !integer(limit, 1, 50) || (beforeVersion !== undefined && !isDshSafeVersionCursor(beforeVersion))) return undefined;
  const value = captureJsonRecord(input, ["cityId", "entries"], ["nextBeforeVersion"]);
  const rows = captureJsonArray(value?.entries, limit);
  if (!value || !rows || value.cityId !== cityId) return undefined;
  const entries: CityStoreOperationalPolicy[] = [];
  let previous = beforeVersion === undefined ? Number.POSITIVE_INFINITY : Number(beforeVersion);
  for (const row of rows) {
    const fields = captureJsonRecord(row, operationalFields);
    const entry = fields && operationalPolicy(fields, cityId);
    if (!entry || entry.version >= previous) return undefined;
    previous = entry.version;
    entries.push(entry);
  }
  const next = value.nextBeforeVersion;
  if (next !== undefined && (entries.length !== limit || !isDshSafeVersionCursor(next) || next !== String(previous))) return undefined;
  return { cityId, entries, ...(typeof next === "string" ? { nextBeforeVersion: next } : {}) };
}
export function isCityStoreOperationalPolicyHistoryPage(input: unknown, cityId: string, limit: number, beforeVersion?: string): input is CityStoreOperationalPolicyHistoryPage {
  return operationalHistory(input,cityId,limit,beforeVersion) !== undefined;
}
function prepareOperationalHistory(cityId:string,limit=20,beforeVersion?:string):PolicyRequest<CityStoreOperationalPolicyHistoryPage>{
  if(!isPublicId(cityId)||!integer(limit,1,50)||(beforeVersion!==undefined&&!isDshSafeVersionCursor(beforeVersion)))invalid();
  const operation="listCityStoreOperationalPolicyHistory";
  const params=new URLSearchParams({limit:String(limit)});
  if(beforeVersion)params.set("beforeVersion",beforeVersion);
  return {operation,path:cityPath(operation,cityId)+"?"+params.toString(),
    admit:(value,signal)=>admitRead(value,body=>operationalHistory(body,cityId,limit,beforeVersion),signal)};
}
export async function listCityStoreOperationalPolicyHistory(baseUrl:string,cityId:string,bearer:string,limit=20,beforeVersion?:string,signal?:AbortSignal):Promise<CityStoreOperationalPolicyHistoryPage>{
  return nativePolicy(baseUrl,bearer,signal,prepareOperationalHistory(cityId,limit,beforeVersion));
}

export interface CityDeliveryDistanceBand {
  upToMeters: number | null;
  ratePerKmMinor: number;
}
export interface CityDeliveryPolicy {
  cityId: string;
  version: number;
  radiusMetres: number;
  updatedAt: string;
  distanceBands?: CityDeliveryDistanceBand[];
}
export type CityDeliveryPolicyState = CityDeliveryPolicy | { cityId: string; version: 0; radiusMetres?: never; updatedAt?: never; distanceBands?: never };
export interface CityDeliveryPolicyPreviewInput {
  expectedVersion: number;
  radiusMetres: number;
  distanceMetres: number;
  distanceBands: CityDeliveryDistanceBand[];
}
export interface CityDeliveryPolicyPreview {
  cityId: string;
  version: number;
  radiusMetres: number;
  distanceMetres: number;
  feeYer: string;
  payable: false;
}
export interface CityDeliveryPolicyChange {
  operationId: string;
  expectedVersion: number;
  radiusMetres: number;
  distanceBands: CityDeliveryDistanceBand[];
  reason: string;
}
export interface CityDeliveryPolicyResult {
  policy: CityDeliveryPolicy;
  replay: boolean;
}

function captureBands(value: unknown): CityDeliveryDistanceBand[] | null {
  const items = captureJsonArray(value, 30);
  if (!items || items.length === 0) return null;
  const size = items.length;
  const result: CityDeliveryDistanceBand[] = [];
  let previous = 0;
  for (let index = 0; index < size; index++) {
    const band = captureJsonRecord(items[index], ["upToMeters", "ratePerKmMinor"]);
    if (!band) return null;
    const { upToMeters, ratePerKmMinor } = band;
    if (!integer(ratePerKmMinor, 1, 100000000)) return null;
    if (index === size - 1) {
      if (upToMeters !== null) return null;
      result.push({ upToMeters, ratePerKmMinor });
    } else {
      if (!integer(upToMeters, previous + 1, 500000)) return null;
      result.push({ upToMeters, ratePerKmMinor });
      previous = upToMeters;
    }
  }
  return result;
}
export function isCityDeliveryDistanceBands(value: unknown): value is CityDeliveryDistanceBand[] {
  return captureBands(value) !== null;
}
function previewSubmission(value: unknown): CityDeliveryPolicyPreviewInput | null {
  const input = captureJsonRecord(value, ["expectedVersion", "radiusMetres", "distanceMetres", "distanceBands"]);
  if (!input) return null;
  const { expectedVersion, radiusMetres, distanceMetres } = input;
  const distanceBands = captureBands(input.distanceBands);
  if (!integer(expectedVersion, 0) || !integer(radiusMetres, 1, 2147483647) ||
    !integer(distanceMetres, 0, radiusMetres) || !distanceBands) return null;
  return { expectedVersion, radiusMetres, distanceMetres, distanceBands };
}
export function isCityDeliveryPolicyPreviewInput(value: unknown): value is CityDeliveryPolicyPreviewInput {
  return previewSubmission(value) !== null;
}
function deliveryPreview(document: unknown, cityId: string, input: CityDeliveryPolicyPreviewInput): CityDeliveryPolicyPreview | undefined {
  const value = captureJsonRecord(document, ["cityId", "version", "radiusMetres", "distanceMetres", "feeYer", "payable"]);
  if (!isPublicId(cityId) || !value || value.cityId !== cityId || value.version !== input.expectedVersion ||
    value.radiusMetres !== input.radiusMetres || value.distanceMetres !== input.distanceMetres || value.payable !== false ||
    !isAdvisoryDistanceFee(value.feeYer, input.distanceMetres)) return undefined;
  return { cityId, version: input.expectedVersion, radiusMetres: input.radiusMetres, distanceMetres: input.distanceMetres, feeYer: value.feeYer, payable: false };
}
export function isCityDeliveryPolicyPreview(document: unknown, cityId: string, input: CityDeliveryPolicyPreviewInput): document is CityDeliveryPolicyPreview {
  const submitted = previewSubmission(input);
  return !!submitted && deliveryPreview(document,cityId,submitted) !== undefined;
}
function deliveryPolicy(value: Record<string, unknown>, cityId: string): CityDeliveryPolicy | undefined {
  if (!isPublicId(cityId) || !exactJsonKeys(value, Object.hasOwn(value,"distanceBands") ?
    ["cityId","version","radiusMetres","updatedAt","distanceBands"] : ["cityId","version","radiusMetres","updatedAt"]) ||
    value.cityId !== cityId || !integer(value.version,1) || !integer(value.radiusMetres,1,2147483647) || !isDateTime(value.updatedAt)) return undefined;
  const distanceBands = Object.hasOwn(value,"distanceBands") ? captureBands(value.distanceBands) : undefined;
  if (distanceBands === null) return undefined;
  return { cityId, version: value.version, radiusMetres: value.radiusMetres, updatedAt: value.updatedAt, ...(distanceBands ? {distanceBands} : {}) };
}
function deliveryState(input: unknown, cityId: string): CityDeliveryPolicyState | undefined {
  const value = captureJsonRecord(input);
  if (!value) return undefined;
  if (isPublicId(cityId) && exactJsonKeys(value,["cityId","version"]) && value.cityId === cityId && value.version === 0) return {cityId,version:0};
  return deliveryPolicy(value,cityId);
}
export function isCityDeliveryPolicy(input: unknown, cityId: string): input is CityDeliveryPolicy {
  const value = captureJsonRecord(input);
  return value !== undefined && deliveryPolicy(value,cityId) !== undefined;
}
export function isCityDeliveryPolicyState(input: unknown, cityId: string): input is CityDeliveryPolicyState {
  return deliveryState(input,cityId) !== undefined;
}
function deliverySubmission(value: unknown): CityDeliveryPolicyChange | null {
  const input = captureJsonRecord(value, ["operationId", "expectedVersion", "radiusMetres", "distanceBands", "reason"]);
  if (!input) return null;
  const { operationId, expectedVersion, radiusMetres, reason } = input;
  const distanceBands = captureBands(input.distanceBands);
  if (!isDshOperationId(operationId) || !integer(expectedVersion, 0, Number.MAX_SAFE_INTEGER - 1) ||
    !integer(radiusMetres, 1, 2147483647) || !distanceBands || !reasonValid(reason)) return null;
  return { operationId, expectedVersion, radiusMetres, distanceBands, reason };
}
export function isCityDeliveryPolicyChange(value: unknown): value is CityDeliveryPolicyChange {
  return deliverySubmission(value) !== null;
}
export function prepareCityDeliveryPolicyChange(value: unknown): CityDeliveryPolicyChange {
  const submitted = deliverySubmission(value);
  if (!submitted) invalid();
  return submitted;
}
export function matchesCityDeliveryPolicy(policy: CityDeliveryPolicy, change: CityDeliveryPolicyChange): boolean {
  return policy.version === change.expectedVersion + 1 && policy.radiusMetres === change.radiusMetres &&
    !!policy.distanceBands && policy.distanceBands.length === change.distanceBands.length &&
    policy.distanceBands.every((band, index) => band.upToMeters === change.distanceBands[index]?.upToMeters &&
      band.ratePerKmMinor === change.distanceBands[index]?.ratePerKmMinor);
}
function deliveryResult(value: unknown, cityId: string, change: CityDeliveryPolicyChange): CityDeliveryPolicyResult | undefined {
  const receipt = envelope(value), fields = captureJsonRecord(receipt?.policy);
  const policy = fields && deliveryPolicy(fields,cityId);
  return receipt && policy && matchesCityDeliveryPolicy(policy,change) ? {policy,replay:receipt.replay} : undefined;
}
export function isCityDeliveryPolicyResult(value: unknown, cityId: string, change: CityDeliveryPolicyChange): value is CityDeliveryPolicyResult {
  const submitted = deliverySubmission(change);
  return !!submitted && deliveryResult(value,cityId,submitted) !== undefined;
}
function prepareDeliveryRead(cityId:string):PolicyRequest<CityDeliveryPolicyState>{
  if(!isPublicId(cityId))throw new DshPublicError(400,"CITY_ID_INVALID");
  const operation="getCityDeliveryPolicy";
  return {operation,path:cityPath(operation,cityId),admit:(value,signal)=>admitRead(value,body=>deliveryState(body,cityId),signal)};
}
function prepareDeliveryPreview(cityId:string,input:CityDeliveryPolicyPreviewInput):PolicyRequest<CityDeliveryPolicyPreview>{
  const submitted=previewSubmission(input);
  if(!isPublicId(cityId)||!submitted)invalid();
  const operation="previewCityDeliveryPolicy";
  return {operation,path:cityPath(operation,cityId),change:submitted,admit:(value,signal)=>admitRead(value,body=>deliveryPreview(body,cityId,submitted),signal)};
}
function prepareDeliveryWrite(cityId:string,change:CityDeliveryPolicyChange):PolicyRequest<CityDeliveryPolicyResult>{
  if(!isPublicId(cityId))invalid();
  const operation="replaceCityDeliveryPolicy",submitted=prepareCityDeliveryPolicyChange(change);
  return {operation,path:cityPath(operation,cityId),change:submitted,admit:(value,signal)=>admitWrite(value,body=>deliveryResult(body,cityId,submitted),signal)};
}
export async function getCityDeliveryPolicy(baseUrl:string,cityId:string,bearer:string,signal?:AbortSignal):Promise<CityDeliveryPolicyState>{
  return nativePolicy(baseUrl,bearer,signal,prepareDeliveryRead(cityId));
}
export async function previewCityDeliveryPolicy(baseUrl:string,cityId:string,bearer:string,input:CityDeliveryPolicyPreviewInput,signal?:AbortSignal):Promise<CityDeliveryPolicyPreview>{
  return nativePolicy(baseUrl,bearer,signal,prepareDeliveryPreview(cityId,input));
}
export async function replaceCityDeliveryPolicy(baseUrl:string,cityId:string,bearer:string,change:CityDeliveryPolicyChange,signal?:AbortSignal):Promise<CityDeliveryPolicyResult>{
  return nativePolicy(baseUrl,bearer,signal,prepareDeliveryWrite(cityId,change));
}

export type CityFulfillmentMode = "BTHWANI_CAPTAIN" | "PARTNER_CAPTAIN" | "CUSTOMER_PICKUP";
export type CityFulfillmentRelation = "DIRECT" | "MARKETPLACE";
export type CityFulfillmentPolicy = Readonly<{
  cityId: string; relation: CityFulfillmentRelation; version: number; allowedModes: CityFulfillmentMode[];
  changedByActor?: string; reason?: string; updatedAt?: string;
}>;
export type CityFulfillmentPolicyChange = Readonly<{
  operationId: string; expectedVersion: number; allowedModes: CityFulfillmentMode[]; reason: string;
}>;
export type CityFulfillmentPolicyResult = Readonly<{ policy: CityFulfillmentPolicy; replay: boolean }>;
const fulfillmentModes: readonly CityFulfillmentMode[] = ["BTHWANI_CAPTAIN", "PARTNER_CAPTAIN", "CUSTOMER_PICKUP"];
function captureModes(value: unknown): CityFulfillmentMode[] | null {
  const items = captureJsonArray(value, fulfillmentModes.length);
  if (!items) return null;
  const result: CityFulfillmentMode[] = [];
  for (const item of items) {
    if (item !== "BTHWANI_CAPTAIN" && item !== "PARTNER_CAPTAIN" && item !== "CUSTOMER_PICKUP") return null;
    if (result.includes(item)) return null;
    result.push(item);
  }
  return result;
}
function canonicalModes(modes: readonly CityFulfillmentMode[]): CityFulfillmentMode[] {
  return fulfillmentModes.filter(mode => modes.includes(mode));
}
function validFulfillmentScope(city: unknown, relation: unknown): boolean {
  return isPublicId(city) && (relation === "DIRECT" || relation === "MARKETPLACE");
}
function fulfillmentPolicy(input: unknown, city: string, relation: CityFulfillmentRelation): CityFulfillmentPolicy | undefined {
  const value = captureJsonRecord(input);
  if (!validFulfillmentScope(city, relation) || !value || value.cityId !== city ||
    value.relation !== relation || !integer(value.version, 0)) return undefined;
  const modes = captureModes(value.allowedModes);
  if (!modes || !canonicalModes(modes).every((mode, index) => mode === modes[index])) return undefined;
  if (value.version === 0) return exactJsonKeys(value, ["cityId", "relation", "version", "allowedModes"]) && modes.length === 0 ?
    {cityId:city,relation,version:0,allowedModes:modes} : undefined;
  if (!exactJsonKeys(value, ["cityId", "relation", "version", "allowedModes", "changedByActor", "reason", "updatedAt"]) ||
    !isIdentityActorId(value.changedByActor) || !reasonValid(value.reason, true) || trimOwnerWhitespace(value.reason) !== value.reason || !isDateTime(value.updatedAt)) return undefined;
  return {cityId:city,relation,version:value.version,allowedModes:modes,changedByActor:value.changedByActor,reason:value.reason as string,updatedAt:value.updatedAt};
}
export function isCityFulfillmentPolicy(input: unknown, city: string, relation: CityFulfillmentRelation): input is CityFulfillmentPolicy {
  return fulfillmentPolicy(input,city,relation) !== undefined;
}
function fulfillmentSubmission(value: unknown): CityFulfillmentPolicyChange | null {
  const input = captureJsonRecord(value, ["operationId", "expectedVersion", "allowedModes", "reason"]);
  if (!input) return null;
  const { operationId, expectedVersion, reason } = input;
  const allowedModes = captureModes(input.allowedModes);
  if (!isDshOperationId(operationId) || !integer(expectedVersion, 0, Number.MAX_SAFE_INTEGER - 1) ||
    !allowedModes || !reasonValid(reason, true)) return null;
  return { operationId, expectedVersion, allowedModes, reason };
}
export function prepareCityFulfillmentPolicyChange(value: unknown): CityFulfillmentPolicyChange {
  const submitted = fulfillmentSubmission(value);
  if (!submitted) invalid();
  return submitted;
}
export function isCityFulfillmentPolicyChange(value: unknown): value is CityFulfillmentPolicyChange {
  return fulfillmentSubmission(value) !== null;
}
function prepareFulfillmentRead(city:string,relation:CityFulfillmentRelation):PolicyRequest<CityFulfillmentPolicy>{
  if(!validFulfillmentScope(city,relation))invalid();
  const operation="getCityFulfillmentPolicy";
  return {operation,path:cityPath(operation,city,relation),admit:(value,signal)=>admitRead(value,body=>fulfillmentPolicy(body,city,relation),signal)};
}
function prepareFulfillmentWrite(city:string,relation:CityFulfillmentRelation,change:CityFulfillmentPolicyChange,actorId?:string):PolicyRequest<CityFulfillmentPolicyResult>{
  if(!validFulfillmentScope(city,relation))invalid();
  const operation="replaceCityFulfillmentPolicy",submitted=prepareCityFulfillmentPolicyChange(change),expected=canonicalModes(submitted.allowedModes);
  return {operation,path:cityPath(operation,city,relation),change:submitted,admit:(value,signal)=>admitWrite(value,body=>{
      const receipt=envelope(body),policy=fulfillmentPolicy(receipt?.policy,city,relation);
      return receipt&&policy&&policy.version===submitted.expectedVersion+1&&policy.reason===trimOwnerWhitespace(submitted.reason)&&
        (actorId===undefined||policy.changedByActor===actorId)&&policy.allowedModes.length===expected.length&&
        expected.every((mode,index)=>mode===policy.allowedModes[index]) ? {policy,replay:receipt.replay} : undefined;
    },signal)};
}
export async function getCityFulfillmentPolicy(baseUrl:string,city:string,relation:CityFulfillmentRelation,bearer:string,signal?:AbortSignal):Promise<CityFulfillmentPolicy>{
  return nativePolicy(baseUrl,bearer,signal,prepareFulfillmentRead(city,relation));
}
export async function replaceCityFulfillmentPolicy(baseUrl:string,city:string,relation:CityFulfillmentRelation,bearer:string,change:CityFulfillmentPolicyChange,signal?:AbortSignal):Promise<CityFulfillmentPolicyResult>{
  return nativePolicy(baseUrl,bearer,signal,prepareFulfillmentWrite(city,relation,change));
}

/** All four policy families share the original owner grant transport and
 * the exact native request preparation, response admission and receipt rules. */
export function createBrowserOperatorPolicies(identityOrigin:string,origin:string,session:BrowserIdentitySession){
  const execute=createBrowserDshAccess(identityOrigin,origin,session,"operator");
  function run<T>(signal:AbortSignal,request:PolicyRequest<T>){
    return execute(signal,request.operation,request.path,request.change,value=>request.admit(value,signal),request.limit);
  }
  return {
    operational(city:string,signal:AbortSignal){return run(signal,prepareOperationalRead(city));},
    replaceOperational(city:string,change:CityStoreOperationalPolicyChange,signal:AbortSignal){return run(signal,prepareOperationalWrite(city,change,session.actorId));},
    operationalHistory(city:string,signal:AbortSignal,limit=20,beforeVersion?:string){return run(signal,prepareOperationalHistory(city,limit,beforeVersion));},
    delivery(city:string,signal:AbortSignal){return run(signal,prepareDeliveryRead(city));},
    previewDelivery(city:string,input:CityDeliveryPolicyPreviewInput,signal:AbortSignal){return run(signal,prepareDeliveryPreview(city,input));},
    replaceDelivery(city:string,change:CityDeliveryPolicyChange,signal:AbortSignal){return run(signal,prepareDeliveryWrite(city,change));},
    fulfillment(city:string,relation:CityFulfillmentRelation,signal:AbortSignal){return run(signal,prepareFulfillmentRead(city,relation));},
    replaceFulfillment(city:string,relation:CityFulfillmentRelation,change:CityFulfillmentPolicyChange,signal:AbortSignal){return run(signal,prepareFulfillmentWrite(city,relation,change,session.actorId));},
    registration(city:string,relation:StoreRegistrationRelation,signal:AbortSignal){return run(signal,prepareRegistrationPolicyRead(city,relation));},
    replaceRegistration(city:string,relation:StoreRegistrationRelation,change:OperatorStoreRegistrationChange,signal:AbortSignal){return run(signal,prepareRegistrationPolicyWrite(city,relation,change,session.actorId));},
    registrationHistory(city:string,relation:StoreRegistrationRelation,signal:AbortSignal,limit=20,beforeVersion?:string){return run(signal,prepareRegistrationPolicyHistory(city,relation,limit,beforeVersion));},
  };
}
