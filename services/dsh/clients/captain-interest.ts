import {
  consumeOwnerResponse, DshPublicError, endpoint, fetchOwnerHeaders, isDateTime, onlyKeys,
  readBoundedOwnerJSON, utf8Within,
} from "./client-core.ts";
import { dshOperations } from "./generated/dsh-operations.ts";
import { privateOwnerRequest } from "./private-owner-request.ts";

export const captainVehicleTypes = ["MOTORCYCLE", "ELECTRIC", "BICYCLE", "NONE"] as const;
export const captainPhoneTypes = ["SMART", "BASIC", "NONE"] as const;
export type CaptainVehicleType = typeof captainVehicleTypes[number];
export type CaptainPhoneType = typeof captainPhoneTypes[number];

export interface CaptainInterestInput {
  name: string;
  phone: string;
  city: string;
  district: string;
  vehicleType: CaptainVehicleType;
  plateRegistered?: boolean;
  phoneType: CaptainPhoneType;
  experienced: boolean;
  experienceDetails?: string;
}
export interface OperatorCaptainInterest extends CaptainInterestInput {
  id: number;
  contacted: boolean;
  createdAt: string;
}
export interface OperatorCaptainInterestPage {
  items: OperatorCaptainInterest[];
  nextCursor?: string;
}
export interface OperatorCaptainInterestFilter {
  city?: string;
  vehicle?: CaptainVehicleType;
  contacted?: boolean;
  before?: number;
  limit?: number;
}

const submissionRequired = ["name", "phone", "city", "district", "vehicleType", "phoneType", "experienced"];
const submissionFields = [...submissionRequired, "plateRegistered", "experienceDetails"];
const ownerRequired = [...submissionRequired, "id", "contacted", "createdAt"];
const ownerFields = [...submissionFields, "id", "contacted", "createdAt"];
const commandBytes = 2048;
// Each bounded text scalar may occupy six wire bytes in Go's JSON encoder
// (HTML escaping). Reserve 512 additional bytes per row for fixed keys,
// enum values, identifiers, booleans, timestamp and punctuation.
const rowBytes = 6 * (100 + 80 + 100 + 200) + 512;
const pageOverheadBytes = 256;

function object(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null ? value as Record<string, unknown> : null;
}
function exactFields(value: Record<string, unknown>, required: readonly string[], allowed: readonly string[]): boolean {
  return onlyKeys(value, allowed) && required.every(key => Object.hasOwn(value, key));
}
function validText(value: unknown, min: number, max: number): value is string {
  if (typeof value !== "string" || !utf8Within(value, max * 4) ||
      /^\p{White_Space}|\p{White_Space}$/u.test(value) || /[\p{Cc}\u200b\ufeff]/u.test(value)) return false;
  const length = Array.from(value).length;
  return length >= min && length <= max;
}
function validPhone(value: unknown, owner: boolean): value is string {
  if (typeof value !== "string") return false;
  const match = (owner ? /^7[0-9]{8}$/ : /^(?:(?:\+967|967))?7[0-9]{8}$/).exec(value);
  return match?.[0] === value;
}
function validVehicle(value: unknown): value is CaptainVehicleType {
  return captainVehicleTypes.includes(value as CaptainVehicleType);
}
function validPhoneType(value: unknown): value is CaptainPhoneType {
  return captainPhoneTypes.includes(value as CaptainPhoneType);
}
function positiveId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
function validInterestFields(value: Record<string, unknown>, owner: boolean): boolean {
  if (!validText(value.name, 4, 100) || !validPhone(value.phone, owner) ||
      !validText(value.city, 2, 80) || !validText(value.district, 2, 100) ||
      !validVehicle(value.vehicleType) || !validPhoneType(value.phoneType) ||
      typeof value.experienced !== "boolean") return false;
  const needsPlate = value.vehicleType === "MOTORCYCLE" || value.vehicleType === "ELECTRIC";
  if (needsPlate ? typeof value.plateRegistered !== "boolean" : value.plateRegistered !== undefined) return false;
  const details = value.experienceDetails;
  return details === undefined ||
    (details === "" && !owner) ||
    (value.experienced && validText(details, 1, 200));
}
function commandBody(input: unknown): string | null {
  const value = object(input);
  if (!value || !exactFields(value, submissionRequired, submissionFields) ||
      !validInterestFields(value, false)) return null;
  // Serialize only the admitted contract fields, not arbitrary object hooks.
  const body = JSON.stringify(Object.fromEntries(submissionFields
    .filter(key => Object.hasOwn(value, key))
    .map(key => [key, value[key]])));
  return utf8Within(body, commandBytes) ? body : null;
}

export function validCaptainInterest(input: unknown): input is CaptainInterestInput {
  return commandBody(input) !== null;
}
export function isOperatorCaptainInterest(input: unknown): input is OperatorCaptainInterest {
  const value = object(input);
  return value !== null && exactFields(value, ownerRequired, ownerFields) &&
    positiveId(value.id) && typeof value.contacted === "boolean" &&
    isDateTime(value.createdAt) && validInterestFields(value, true);
}

export async function submitCaptainInterest(
  baseUrl: string, input: CaptainInterestInput, signal?: AbortSignal,
): Promise<void> {
  const body = commandBody(input);
  if (body === null) throw new DshPublicError(400, "INVALID_REQUEST");
  if (signal?.aborted) throw new DshPublicError(0, "OPERATION_RESULT_UNKNOWN");
  const url = endpoint(baseUrl, dshOperations.submitPublicCaptainInterest.path);
  let response: Response;
  try {
    response = await fetchOwnerHeaders(url.toString(), {
      method: "POST", signal: signal ?? null, redirect: "error",
      credentials: "omit", cache: "no-store",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body,
    });
  } catch { throw new DshPublicError(0, "OPERATION_RESULT_UNKNOWN"); }

  return consumeOwnerResponse(response, async () => {
    if (signal?.aborted) throw new DshPublicError(0, "OPERATION_RESULT_UNKNOWN");
    if (![202, 400, 429].includes(response.status)) {
      throw new DshPublicError(response.status, "OPERATION_RESULT_UNKNOWN");
    }
    const malformed = () => new DshPublicError(502, "OPERATION_RESULT_UNKNOWN");
    let document: unknown;
    try { document = await readBoundedOwnerJSON(response, 128, 256, signal, "private-json"); }
    catch { throw malformed(); }
    const receipt = object(document);
    if (!receipt || signal?.aborted) throw malformed();
    if (response.status === 202 && exactFields(receipt, ["received"], ["received"]) && receipt.received === true) return;
    if (exactFields(receipt, ["error"], ["error"])) {
      if (response.status === 400 && receipt.error === "INVALID_REQUEST") throw new DshPublicError(400, "INVALID_REQUEST");
      if (response.status === 429 && receipt.error === "RATE_LIMITED") throw new DshPublicError(429, "RATE_LIMITED");
    }
    throw malformed();
  });
}

/** Canonical owner query admission, shared by transport and direct UI consumers. */
export function captainInterestFilterQuery(options: OperatorCaptainInterestFilter = {}): URLSearchParams | null {
  const { before, city, vehicle, contacted } = options;
  const limit = options.limit ?? 20;
  if (!positiveId(limit) || limit > 50 ||
      (before !== undefined && !positiveId(before)) ||
      (city !== undefined && !validText(city, 2, 80)) ||
      (vehicle !== undefined && !validVehicle(vehicle)) ||
      (contacted !== undefined && typeof contacted !== "boolean")) return null;
  const query = new URLSearchParams({ limit: String(limit) });
  if (before !== undefined) query.set("before", String(before));
  if (city !== undefined) query.set("city", city);
  if (vehicle !== undefined) query.set("vehicle", vehicle);
  if (contacted !== undefined) query.set("contacted", String(contacted));
  // The admitted scalar and field bounds fit the owner transport envelope,
  // including a continuation. Do not impose a smaller encoding-dependent domain.
  return query;
}

export async function listOperatorCaptainInterest(
  baseUrl: string, bearer: string, options: OperatorCaptainInterestFilter & { signal?: AbortSignal } = {},
): Promise<OperatorCaptainInterestPage> {
  const { before, city, vehicle, contacted, signal } = options;
  const limit = options.limit ?? 20;
  const query = captainInterestFilterQuery(options);
  if (!query) throw new DshPublicError(400, "INVALID_REQUEST");
  const wire = query.toString();

  const document = await privateOwnerRequest(baseUrl,
    dshOperations.listOperatorCaptainInterest.path + "?" + wire,
    bearer, "GET", undefined, signal, [200], pageOverheadBytes + limit * rowBytes);
  const invalid = () => new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  const page = object(document);
  if (!page || !exactFields(page, ["items"], ["items", "nextCursor"]) ||
      !Array.isArray(page.items) || page.items.length > limit) throw invalid();

  let previous = before;
  for (const item of page.items) {
    if (!isOperatorCaptainInterest(item) ||
        (previous !== undefined && item.id >= previous) ||
        (city !== undefined && item.city !== city) ||
        (vehicle !== undefined && item.vehicleType !== vehicle) ||
        (contacted !== undefined && item.contacted !== contacted)) throw invalid();
    previous = item.id;
  }
  if (page.nextCursor !== undefined &&
      (page.items.length !== limit || page.nextCursor !== String(previous))) throw invalid();
  return document as OperatorCaptainInterestPage;
}

export async function markOperatorCaptainInterestContacted(
  baseUrl: string, bearer: string, id: number, signal?: AbortSignal,
): Promise<OperatorCaptainInterest> {
  if (!positiveId(id)) throw new DshPublicError(400, "INVALID_REQUEST");
  const document = await privateOwnerRequest(baseUrl,
    dshOperations.markOperatorCaptainInterestContacted.path.replace("{id}", String(id)),
    bearer, "PATCH", { contacted: true }, signal, [200], rowBytes);
  if (!isOperatorCaptainInterest(document) || document.id !== id || !document.contacted) {
    throw new DshPublicError(502, "OPERATION_RESULT_UNKNOWN");
  }
  return document;
}
