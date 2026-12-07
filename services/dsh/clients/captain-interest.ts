import { captureJsonArray, captureJsonRecord, exactJsonKeys } from "@bthwani/http-json";
import type { BrowserIdentitySession } from "@bthwani/identity";
import { dshOperations } from "./generated/dsh-operations.ts";
import { isDateTime } from "./owner-datetime.ts";
import { endpoint } from "./owner-endpoint.ts";
import { DshPublicError } from "./owner-error.ts";
import { consumeOwnerResponse, fetchOwnerHeaders, readBoundedOwnerJSON } from "./owner-response.ts";
import { createBrowserDshAccess, privateOwnerRequest } from "./private-owner-request.ts";
import { utf8Within } from "./wire-values.ts";

export const captainVehicleTypes = Object.freeze(["MOTORCYCLE", "ELECTRIC", "BICYCLE", "NONE"] as const);
export const captainPhoneTypes = Object.freeze(["SMART", "BASIC", "NONE"] as const);
export type CaptainVehicleType = typeof captainVehicleTypes[number];
export type CaptainPhoneType = typeof captainPhoneTypes[number];

/** DSH intake rule, shared by command admission and form presentation. */
export function captainInterestRequiresPlate(vehicle: CaptainVehicleType): boolean {
  return vehicle === "MOTORCYCLE" || vehicle === "ELECTRIC";
}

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
const submissionOptional = ["plateRegistered", "experienceDetails"];
const ownerRequired = [...submissionRequired, "id", "contacted", "createdAt"];

// Each bounded text scalar may occupy six wire bytes in Go's JSON encoder
// (HTML escaping). Reserve 512 additional bytes per row for fixed keys,
// enum values, identifiers, booleans, timestamp and punctuation.
const rowBytes = 6 * (100 + 80 + 100 + 200) + 512;
const pageOverheadBytes = 256;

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
  const needsPlate = captainInterestRequiresPlate(value.vehicleType);
  if (needsPlate ? typeof value.plateRegistered !== "boolean" : value.plateRegistered !== undefined) return false;
  const details = value.experienceDetails;
  return details === undefined ||
    (details === "" && !owner) ||
    (value.experienced && validText(details, 1, 200));
}
function commandBody(input: unknown): string | null {
  const command = captureJsonRecord(input, submissionRequired, submissionOptional);
  return command && validInterestFields(command, false) ? JSON.stringify(command) : null;
}

export function validCaptainInterest(input: unknown): input is CaptainInterestInput {
  return commandBody(input) !== null;
}
function interestSnapshot(input: unknown): OperatorCaptainInterest | undefined {
  const value = captureJsonRecord(input, ownerRequired, submissionOptional);
  if (!value || !positiveId(value.id) || typeof value.contacted !== "boolean" ||
    !isDateTime(value.createdAt) || !validInterestFields(value, true)) return undefined;
  return { ...value } as unknown as OperatorCaptainInterest;
}
export function isOperatorCaptainInterest(input: unknown): input is OperatorCaptainInterest {
  return interestSnapshot(input) !== undefined;
}

export async function submitCaptainInterest(
  baseUrl: string, input: CaptainInterestInput, signal?: AbortSignal,
): Promise<void> {
  const body = commandBody(input);
  if (body === null) throw new DshPublicError(400, "INVALID_REQUEST");
  if (signal?.aborted) throw new DshPublicError(0, "OPERATION_RESULT_UNKNOWN");
  const url = endpoint(baseUrl, dshOperations.submitPublicCaptainInterest.path, "anonymous-owner");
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
    const receipt = captureJsonRecord(document);
    if (!receipt || signal?.aborted) throw malformed();
    if (response.status === 202 && exactJsonKeys(receipt, ["received"]) && receipt.received === true) return;
    if (exactJsonKeys(receipt, ["error"])) {
      if (response.status === 400 && receipt.error === "INVALID_REQUEST") throw new DshPublicError(400, "INVALID_REQUEST");
      if (response.status === 429 && receipt.error === "RATE_LIMITED") throw new DshPublicError(429, "RATE_LIMITED");
    }
    throw malformed();
  });
}

const filterKeys = ["before", "city", "vehicle", "contacted", "limit"];

/** Admit one detached filter for both the query and the receipt constraints. */
function admitInterestFilter(filter: Record<string, unknown> | undefined) {
  if (!filter) return null;
  const { before, city, vehicle, contacted } = filter;
  const limit = filter.limit === undefined ? 20 : filter.limit;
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
  return { query, before, city, vehicle, contacted, limit };
}

/** Canonical owner query projection for direct UI consumers. */
export function captainInterestFilterQuery(options: OperatorCaptainInterestFilter = {}): URLSearchParams | null {
  return admitInterestFilter(captureJsonRecord(options, [], filterKeys))?.query ?? null;
}

function prepareInterestPage(fields: Record<string, unknown> | undefined) {
  const filter = admitInterestFilter(fields);
  if (!filter) throw new DshPublicError(400, "INVALID_REQUEST");
  const { query, before, city, vehicle, contacted, limit } = filter;
  const operation = "listOperatorCaptainInterest" as const;
  return { operation, path: dshOperations[operation].path + "?" + query.toString(), limit: pageOverheadBytes + limit * rowBytes,
    admit(document: unknown): OperatorCaptainInterestPage {
      const invalid = () => new DshPublicError(502, "OWNER_RESPONSE_INVALID");
      const page = captureJsonRecord(document, ["items"], ["nextCursor"]);
      const rows = captureJsonArray(page?.items, limit);
      if (!page || !rows) throw invalid();
      const items: OperatorCaptainInterest[] = [];
      let previous = before;
      for (const row of rows) {
        const item = interestSnapshot(row);
        if (!item ||
            (previous !== undefined && item.id >= previous) ||
            (city !== undefined && item.city !== city) ||
            (vehicle !== undefined && item.vehicleType !== vehicle) ||
            (contacted !== undefined && item.contacted !== contacted)) throw invalid();
        previous = item.id;
        items.push(item);
      }
      if (page.nextCursor !== undefined &&
          (items.length !== limit || page.nextCursor !== String(previous))) throw invalid();
      return { items, ...(typeof page.nextCursor === "string" ? { nextCursor: page.nextCursor } : {}) };
    } };
}

function prepareInterestContact(id: number) {
  if (!positiveId(id)) throw new DshPublicError(400, "INVALID_REQUEST");
  const operation = "markOperatorCaptainInterestContacted" as const;
  return { operation, path: dshOperations[operation].path.replace("{id}", String(id)), change: { contacted: true }, limit: rowBytes,
    admit(document: unknown): OperatorCaptainInterest {
      const item = interestSnapshot(document);
      if (!item || item.id !== id || !item.contacted) {
        throw new DshPublicError(502, "OPERATION_RESULT_UNKNOWN");
      }
      return item;
    } };
}

export async function listOperatorCaptainInterest(
  baseUrl: string, bearer: string, options: OperatorCaptainInterestFilter & { signal?: AbortSignal } = {},
): Promise<OperatorCaptainInterestPage> {
  const fields = captureJsonRecord(options, [], [...filterKeys, "signal"]);
  if (!fields) throw new DshPublicError(400, "INVALID_REQUEST");
  const { signal, ...filter } = fields;
  if (signal !== undefined && !(signal instanceof AbortSignal)) throw new DshPublicError(400, "INVALID_REQUEST");
  const request = prepareInterestPage(filter);
  return request.admit(await privateOwnerRequest(baseUrl, request.path, bearer, "GET", undefined, signal, [200], request.limit));
}

export async function markOperatorCaptainInterestContacted(
  baseUrl: string, bearer: string, id: number, signal?: AbortSignal,
): Promise<OperatorCaptainInterest> {
  const request = prepareInterestContact(id);
  return request.admit(await privateOwnerRequest(baseUrl, request.path, bearer, "PATCH", request.change, signal, [200], request.limit));
}

/** Candidate contact data remains private DSH data. No standing or account is created. */
export function createBrowserCaptainInterest(identityOrigin: string, origin: string, session: BrowserIdentitySession) {
  const { execute } = createBrowserDshAccess(identityOrigin, origin, session, ["operator"]);
  return {
    list(signal: AbortSignal, options: OperatorCaptainInterestFilter = {}) {
      const request = prepareInterestPage(captureJsonRecord(options, [], filterKeys));
      return execute(signal, request.operation, request.path, undefined, request.admit, request.limit);
    },
    contact(signal: AbortSignal, id: number) {
      const request = prepareInterestContact(id);
      return execute(signal, request.operation, request.path, request.change, request.admit, request.limit);
    },
  };
}
