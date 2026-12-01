import { DshPublicError, onlyKeys, validOwnerActorId } from "./client-core.ts";
import { dshOperations } from "./generated/dsh-operations.ts";
import { privateOwnerRequest } from "./private-owner-request.ts";

const employeeId = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const storeId = /^[a-z0-9-]{1,64}$/;
const dateOnly = /^\d{4}-\d{2}-\d{2}$/;
const utcTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const pageSize = 30;

export type EmployeeEndState = "NO_END_DATE" | "HAS_END_DATE";
export interface EmployeeRecord {
  id: string;
  displayName: string;
  department: string;
  jobTitle: string;
  startDate: string;
  endDate: string | null;
}

export type EmployeeRegistration = Omit<EmployeeRecord, "id" | "endDate"> & { operationId: string };
// These public type names remain supported by the existing Operator consumers.
export type CompanyEmployee = EmployeeRecord;
export type CompanyEmployeeRegistration = EmployeeRegistration;
export interface CompanyEmployeeRegistrationAudit {
  employeeId: string;
  registeredByActorId: string;
  recordedAt: string;
}

type EmployeePage = { items: EmployeeRecord[]; nextCursor: string | null };

export function isCompanyEmployeeId(value: unknown): value is string {
  return typeof value === "string" && employeeId.test(value);
}

export function validEmployeeEndState(value: unknown): value is EmployeeEndState {
  return value === "NO_END_DATE" || value === "HAS_END_DATE";
}

function validPageSelector(cursor: unknown, endState: unknown): boolean {
  return (cursor === undefined || isCompanyEmployeeId(cursor)) &&
    (endState === undefined || validEmployeeEndState(endState));
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The Go owner uses strings.TrimSpace (Unicode White_Space), not ECMAScript
 * trim, which treats U+FEFF and U+0085 differently. Stored rows are canonical.
 */
function ownerText(value: string): string {
  return value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
}

export type EmployeeRegistrationDraft = Omit<EmployeeRegistration, "operationId">;

export function normalizeEmployeeRegistrationDraft(draft: EmployeeRegistrationDraft): EmployeeRegistrationDraft {
  return {
    displayName: ownerText(draft.displayName),
    department: ownerText(draft.department),
    jobTitle: ownerText(draft.jobTitle),
    startDate: draft.startDate.trim(),
  };
}

function validText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value === ownerText(value) &&
    !/[\p{Cc}\p{Cs}\uFFFD]/u.test(value) && [...value].length <= max;
}

function validDate(value: unknown): value is string {
  if (typeof value !== "string" || !dateOnly.test(value) || value.startsWith("0000-")) return false;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value;
}

function validEmploymentFields(value: Record<string, unknown>): boolean {
  return validText(value.displayName, 120) && validText(value.department, 80) &&
    validText(value.jobTitle, 80) && validDate(value.startDate);
}

function isEmployee(value: unknown): value is EmployeeRecord {
  return object(value) &&
    onlyKeys(value, ["id", "displayName", "department", "jobTitle", "startDate", "endDate"]) &&
    isCompanyEmployeeId(value.id) && validEmploymentFields(value) &&
    (value.endDate === null || (validDate(value.endDate) &&
      typeof value.startDate === "string" && value.endDate >= value.startDate));
}

function invalidQuery(): DshPublicError {
  return new DshPublicError(400, "EMPLOYEE_QUERY_INVALID");
}

function invalidReceipt(): DshPublicError {
  return new DshPublicError(502, "OWNER_RESPONSE_INVALID");
}

export function parseEmployeePage(result: unknown, cursor?: string, endState?: EmployeeEndState): EmployeePage {
  if (!validPageSelector(cursor, endState) || !object(result) ||
    !onlyKeys(result, ["items", "nextCursor"]) || !Array.isArray(result.items) ||
    result.items.length > pageSize || !result.items.every(isEmployee)) {
    throw invalidReceipt();
  }

  const items: EmployeeRecord[] = result.items;
  const nextCursor = result.nextCursor;
  if (nextCursor !== null && (!isCompanyEmployeeId(nextCursor) ||
    items.length !== pageSize || nextCursor !== items.at(-1)?.id)) {
    throw invalidReceipt();
  }

  if (items.some((item, index) =>
    item.id <= (items[index - 1]?.id ?? cursor ?? "") ||
    (endState === "NO_END_DATE" && item.endDate !== null) ||
    (endState === "HAS_END_DATE" && item.endDate === null))) {
    throw invalidReceipt();
  }
  return { items, nextCursor };
}

export function parseEmployeeDetail(result: unknown, id: string): EmployeeRecord {
  if (!isEmployee(result) || result.id !== id) throw invalidReceipt();
  return result;
}

export function parseEmployeeRegistrationAudit(result: unknown, id: string): CompanyEmployeeRegistrationAudit {
  if (!isCompanyEmployeeId(id) || !object(result) ||
    !onlyKeys(result, ["employeeId", "registeredByActorId", "recordedAt"]) ||
    result.employeeId !== id || !validOwnerActorId(result.registeredByActorId)) {
    throw invalidReceipt();
  }

  const recordedAt = result.recordedAt;
  if (typeof recordedAt !== "string" || !utcTimestamp.test(recordedAt) ||
    !validDate(recordedAt.slice(0, 10)) || !Number.isFinite(Date.parse(recordedAt)) ||
    new Date(recordedAt).toISOString().slice(0, 19) !== recordedAt.slice(0, 19)) {
    throw invalidReceipt();
  }
  return { employeeId: id, registeredByActorId: result.registeredByActorId, recordedAt };
}

export function validEmployeeRegistration(input: unknown): input is CompanyEmployeeRegistration {
  if (!object(input) || !onlyKeys(input, ["operationId", "displayName", "department", "jobTitle", "startDate"]) ||
    !isCompanyEmployeeId(input.operationId) || typeof input.displayName !== "string" ||
    typeof input.department !== "string" || typeof input.jobTitle !== "string" || !validDate(input.startDate)) return false;
  return validEmploymentFields(normalizeEmployeeRegistrationDraft({
    displayName: input.displayName, department: input.department, jobTitle: input.jobTitle, startDate: input.startDate,
  }));
}

async function listEmployees(
  owner: string, bearer: string, path: string, cursor?: string, signal?: AbortSignal, endState?: EmployeeEndState,
): Promise<EmployeePage> {
  if (!validPageSelector(cursor, endState)) throw invalidQuery();
  const params = new URLSearchParams();
  if (cursor !== undefined) params.set("cursor", cursor);
  if (endState !== undefined) params.set("endState", endState);
  const query = params.size ? "?" + params.toString() : "";
  const result = await privateOwnerRequest(owner, path + query, bearer, "GET", undefined, signal);
  return parseEmployeePage(result, cursor, endState);
}

function employeePath(path: string, id: string): string {
  if (!isCompanyEmployeeId(id)) throw invalidQuery();
  return path.replace("{id}", encodeURIComponent(id));
}

async function getEmployee(
  owner: string, bearer: string, operationPath: string, id: string, signal?: AbortSignal,
): Promise<EmployeeRecord> {
  const result = await privateOwnerRequest(owner, employeePath(operationPath, id), bearer, "GET", undefined, signal);
  return parseEmployeeDetail(result, id);
}

async function getEmployeeRegistrationAudit(
  owner: string, bearer: string, operationPath: string, id: string, signal?: AbortSignal,
): Promise<CompanyEmployeeRegistrationAudit> {
  const result = await privateOwnerRequest(owner, employeePath(operationPath, id), bearer, "GET", undefined, signal);
  return parseEmployeeRegistrationAudit(result, id);
}

async function registerEmployee(
  owner: string, bearer: string, path: string, input: CompanyEmployeeRegistration, signal?: AbortSignal,
): Promise<string> {
  if (!validEmployeeRegistration(input)) {
    throw new DshPublicError(400, "EMPLOYEE_REGISTRATION_INVALID");
  }
  const result = await privateOwnerRequest(owner, path, bearer, "POST", {
    operationId: input.operationId, ...normalizeEmployeeRegistrationDraft(input),
  }, signal);
  if (!object(result) || !onlyKeys(result, ["id"]) || !isCompanyEmployeeId(result.id)) {
    throw new DshPublicError(502, "OPERATION_RESULT_UNKNOWN");
  }
  return result.id;
}

function merchantEmployeePath(path: string, store: string): string {
  if (typeof store !== "string" || !storeId.test(store)) throw invalidQuery();
  return path.replace("{storeID}", store);
}

export const listCompanyEmployees = (owner: string, bearer: string, cursor?: string, signal?: AbortSignal, endState?: EmployeeEndState) =>
  listEmployees(owner, bearer, dshOperations.listCompanyEmployees.path, cursor, signal, endState);
export const getCompanyEmployee = (owner: string, bearer: string, id: string, signal?: AbortSignal) =>
  getEmployee(owner, bearer, dshOperations.getCompanyEmployee.path, id, signal);
export const getCompanyEmployeeRegistrationAudit = (owner: string, bearer: string, id: string, signal?: AbortSignal) =>
  getEmployeeRegistrationAudit(owner, bearer, dshOperations.getCompanyEmployeeRegistrationAudit.path, id, signal);
export const registerCompanyEmployee = (owner: string, bearer: string, input: CompanyEmployeeRegistration, signal?: AbortSignal) =>
  registerEmployee(owner, bearer, dshOperations.registerCompanyEmployee.path, input, signal);

export async function listMerchantEmployees(owner: string, bearer: string, store: string, cursor?: string, signal?: AbortSignal, endState?: EmployeeEndState) {
  return listEmployees(owner, bearer, merchantEmployeePath(dshOperations.listMerchantEmployees.path, store), cursor, signal, endState);
}
export async function getMerchantEmployee(owner: string, bearer: string, store: string, id: string, signal?: AbortSignal) {
  return getEmployee(owner, bearer, merchantEmployeePath(dshOperations.getMerchantEmployee.path, store), id, signal);
}
export async function getMerchantEmployeeRegistrationAudit(owner: string, bearer: string, store: string, id: string, signal?: AbortSignal) {
  return getEmployeeRegistrationAudit(owner, bearer, merchantEmployeePath(dshOperations.getMerchantEmployeeRegistrationAudit.path, store), id, signal);
}
export async function registerMerchantEmployee(owner: string, bearer: string, store: string, input: CompanyEmployeeRegistration, signal?: AbortSignal) {
  return registerEmployee(owner, bearer, merchantEmployeePath(dshOperations.registerMerchantEmployee.path, store), input, signal);
}
