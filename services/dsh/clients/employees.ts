import { captureJsonArray, captureJsonRecord, exactJsonKeys } from "@bthwani/http-json";
import { type BrowserIdentitySession, createIdentityExpiryClock, isIdentityActorId } from "@bthwani/identity";
import { dshOperations } from "./generated/dsh-operations.ts";
import { DshPublicError } from "./owner-error.ts";
import { createBrowserDshAccess, privateOwnerRequest } from "./private-owner-request.ts";
import { isPublicId, trimOwnerWhitespace } from "./wire-values.ts";

const employeeId = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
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
  version: number;
}

export type EmployeeRegistration = Omit<EmployeeRecord, "id" | "endDate" | "version"> & { operationId: string };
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

export type EmployeeRegistrationDraft = Omit<EmployeeRegistration, "operationId">;

export function normalizeEmployeeRegistrationDraft(draft: EmployeeRegistrationDraft): EmployeeRegistrationDraft {
  return {
    displayName: trimOwnerWhitespace(draft.displayName),
    department: trimOwnerWhitespace(draft.department),
    jobTitle: trimOwnerWhitespace(draft.jobTitle),
    startDate: draft.startDate.trim(),
  };
}

function validText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value === trimOwnerWhitespace(value) &&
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

function employeeSnapshot(input: unknown): EmployeeRecord | undefined {
  const value = captureJsonRecord(input, ["id", "displayName", "department", "jobTitle", "startDate", "endDate", "version"]);
  if (!value || !isCompanyEmployeeId(value.id) || !validVersion(value.version) ||
    !validEmploymentFields(value) || !(value.endDate === null || (validDate(value.endDate) &&
      typeof value.startDate === "string" && value.endDate >= value.startDate))) return undefined;
  return { ...value } as unknown as EmployeeRecord;
}

function invalidQuery(): DshPublicError {
  return new DshPublicError(400, "EMPLOYEE_QUERY_INVALID");
}

function employeePageQuery(cursor?: string, endState?: EmployeeEndState): string {
  if (!validPageSelector(cursor, endState)) throw invalidQuery();
  const params = new URLSearchParams();
  if (cursor !== undefined) params.set("cursor", cursor);
  if (endState !== undefined) params.set("endState", endState);
  return params.size ? "?"+params.toString() : "";
}

function validHistorySelector(beforeVersion: unknown): boolean {
  return beforeVersion === undefined || (validVersion(beforeVersion) && beforeVersion >= 2);
}

function employeeHistoryQuery(beforeVersion?: number): string {
  if (!validHistorySelector(beforeVersion)) throw invalidQuery();
  return beforeVersion === undefined ? "" : "?beforeVersion="+beforeVersion;
}

function validRecordedAt(value: unknown): value is string {
  return typeof value === "string" && utcTimestamp.test(value) && validDate(value.slice(0, 10)) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 19) === value.slice(0, 19);
}

function invalidReceipt(): DshPublicError {
  return new DshPublicError(502, "OWNER_RESPONSE_INVALID");
}

export function parseEmployeePage(result: unknown, cursor?: string, endState?: EmployeeEndState): EmployeePage {
  const page = captureJsonRecord(result, ["items", "nextCursor"]);
  const rows = captureJsonArray(page?.items, pageSize);
  if (!validPageSelector(cursor, endState) || !page || !rows) throw invalidReceipt();
  const items = rows.map(row => {
    const item = employeeSnapshot(row);
    if (!item) throw invalidReceipt();
    return item;
  });
  const nextCursor = page.nextCursor;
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
  const employee = employeeSnapshot(result);
  if (!employee || employee.id !== id) throw invalidReceipt();
  return employee;
}

export function parseEmployeeRegistrationAudit(input: unknown, id: string): CompanyEmployeeRegistrationAudit {
  const result = captureJsonRecord(input, ["employeeId", "registeredByActorId", "recordedAt"]);
  if (!isCompanyEmployeeId(id) || !result ||
    result.employeeId !== id || !isIdentityActorId(result.registeredByActorId)) {
    throw invalidReceipt();
  }

  const recordedAt = result.recordedAt;
  if (!validRecordedAt(recordedAt)) {
    throw invalidReceipt();
  }
  return { employeeId: id, registeredByActorId: result.registeredByActorId, recordedAt };
}

function registrationSnapshot(input: unknown): EmployeeRegistration | undefined {
  const value = captureJsonRecord(input, ["operationId", "displayName", "department", "jobTitle", "startDate"]);
  if (!value || !isCompanyEmployeeId(value.operationId) || typeof value.displayName !== "string" ||
    typeof value.department !== "string" || typeof value.jobTitle !== "string" || !validDate(value.startDate)) return undefined;
  const fields = normalizeEmployeeRegistrationDraft({
    displayName: value.displayName, department: value.department, jobTitle: value.jobTitle, startDate: value.startDate,
  });
  return validEmploymentFields(fields) ? { operationId: value.operationId, ...fields } : undefined;
}

export function validEmployeeRegistration(input: unknown): input is EmployeeRegistration {
  return registrationSnapshot(input) !== undefined;
}

async function listEmployees(
  owner: string, bearer: string, path: string, cursor?: string, signal?: AbortSignal, endState?: EmployeeEndState,
): Promise<EmployeePage> {
  const query = employeePageQuery(cursor, endState);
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

function prepareRegistration(input: EmployeeRegistration): EmployeeRegistration {
  const command = registrationSnapshot(input);
  if (!command) throw new DshPublicError(400, "EMPLOYEE_REGISTRATION_INVALID");
  return command;
}
function registrationReceipt(input: unknown): string {
  const result = captureJsonRecord(input, ["id"]);
  if (!result || !isCompanyEmployeeId(result.id)) throw new DshPublicError(502, "OPERATION_RESULT_UNKNOWN");
  return result.id;
}
async function registerEmployee(owner:string,bearer:string,path:string,input:EmployeeRegistration,signal?:AbortSignal):Promise<string>{
  return registrationReceipt(await privateOwnerRequest(owner,path,bearer,"POST",prepareRegistration(input),signal));
}

function merchantEmployeePath(path: string, store: string): string {
  if (!isPublicId(store)) throw invalidQuery();
  return path.replace("{storeID}", store);
}

export const listCompanyEmployees = (owner: string, bearer: string, cursor?: string, signal?: AbortSignal, endState?: EmployeeEndState) =>
  listEmployees(owner, bearer, dshOperations.listCompanyEmployees.path, cursor, signal, endState);
export const getCompanyEmployee = (owner: string, bearer: string, id: string, signal?: AbortSignal) =>
  getEmployee(owner, bearer, dshOperations.getCompanyEmployee.path, id, signal);
export const getCompanyEmployeeRegistrationAudit = (owner: string, bearer: string, id: string, signal?: AbortSignal) =>
  getEmployeeRegistrationAudit(owner, bearer, dshOperations.getCompanyEmployeeRegistrationAudit.path, id, signal);
export const registerCompanyEmployee = (owner: string, bearer: string, input: EmployeeRegistration, signal?: AbortSignal) =>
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
export async function registerMerchantEmployee(owner: string, bearer: string, store: string, input: EmployeeRegistration, signal?: AbortSignal) {
  return registerEmployee(owner, bearer, merchantEmployeePath(dshOperations.registerMerchantEmployee.path, store), input, signal);
}

export type EmployeeProfileFields = Pick<EmployeeRecord, "displayName" | "department" | "jobTitle">;
export type EmployeeProfileChange = { expectedVersion: number; profile: EmployeeProfileFields; reason: string };
export type EmployeeProfileEvent = { employeeId: string; version: number; changedByActorId: string; recordedAt: string; reason: string; before: EmployeeProfileFields; after: EmployeeProfileFields };
export type EmployeeProfileHistory = { items: EmployeeProfileEvent[]; nextBeforeVersion: number | null };

function validVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function profileFields(input: unknown, normalize = false): EmployeeProfileFields | undefined {
  const fields = captureJsonRecord(input);
  if (!fields || !exactJsonKeys(fields, ["displayName", "department", "jobTitle"])) return undefined;
  const clean = (value: unknown) => normalize && typeof value === "string" ? trimOwnerWhitespace(value) : value;
  const displayName = clean(fields.displayName), department = clean(fields.department), jobTitle = clean(fields.jobTitle);
  if (!validText(displayName, 120) || !validText(department, 80) || !validText(jobTitle, 80)) return undefined;
  return { displayName, department, jobTitle };
}

function sameProfile(a: EmployeeProfileFields, b: EmployeeProfileFields): boolean {
  return a.displayName === b.displayName && a.department === b.department && a.jobTitle === b.jobTitle;
}

export function normalizeEmployeeProfileChange(input: unknown): EmployeeProfileChange {
  const fields = captureJsonRecord(input);
  const profile = profileFields(fields?.profile, true);
  const reason = typeof fields?.reason === "string" ? trimOwnerWhitespace(fields.reason) : undefined;
  if (!fields || !exactJsonKeys(fields, ["expectedVersion", "profile", "reason"]) ||
    !validVersion(fields.expectedVersion) || fields.expectedVersion === Number.MAX_SAFE_INTEGER ||
    !profile || !validText(reason, 240)) throw new DshPublicError(400, "EMPLOYEE_PROFILE_INVALID");
  return { expectedVersion: fields.expectedVersion, profile, reason };
}

export function parseEmployeeProfileEvent(input: unknown, id: string): EmployeeProfileEvent {
  const event = captureJsonRecord(input);
  const before = profileFields(event?.before), after = profileFields(event?.after);
  if (!event || !exactJsonKeys(event, ["employeeId", "version", "changedByActorId", "recordedAt", "reason", "before", "after"]) ||
    !isCompanyEmployeeId(id) || event.employeeId !== id || !validVersion(event.version) || event.version < 2 ||
    !isIdentityActorId(event.changedByActorId) || !validText(event.reason, 240) ||
    !validRecordedAt(event.recordedAt) ||
    !before || !after || sameProfile(before, after)) throw invalidReceipt();
  return { employeeId: id, version: event.version, changedByActorId: event.changedByActorId, recordedAt: event.recordedAt, reason: event.reason, before, after };
}

export function parseEmployeeProfileHistory(input: unknown, id: string, beforeVersion?: number): EmployeeProfileHistory {
  const page = captureJsonRecord(input);
  const rows = captureJsonArray(page?.items, pageSize);
  if (!page || !exactJsonKeys(page, ["items", "nextBeforeVersion"]) || !rows || !isCompanyEmployeeId(id) ||
    !validHistorySelector(beforeVersion)) throw invalidReceipt();
  const items = rows.map(row => parseEmployeeProfileEvent(row, id));
  const last = items.at(-1);
  if (items.some((row, index) => {
    if (beforeVersion !== undefined && row.version >= beforeVersion) return true;
    if (index === 0) return false;
    const previous = items[index - 1];
    return !previous || row.version !== previous.version - 1 || !sameProfile(row.after, previous.before);
  }) ||
    (page.nextBeforeVersion !== null && (items.length !== pageSize || !last || last.version <= 2 || page.nextBeforeVersion !== last.version)) ||
    (page.nextBeforeVersion === null && last && last.version !== 2)) throw invalidReceipt();
  return { items, nextBeforeVersion: page.nextBeforeVersion as number | null };
}

// Native and browser owner contracts admit the same historical receipt.
// A historical event is not a new current row.
export function parseEmployeeProfileChangeReceipt(input: unknown, id: string, actor: string, change: EmployeeProfileChange): EmployeeProfileEvent {
  try {
    const expected = normalizeEmployeeProfileChange(change);
    const event = parseEmployeeProfileEvent(input, id);
    if (!isIdentityActorId(actor) || event.version !== expected.expectedVersion + 1 || event.changedByActorId !== actor ||
      event.reason !== expected.reason || !sameProfile(event.after, expected.profile)) throw invalidReceipt();
    return event;
  } catch { throw new DshPublicError(502, "OPERATION_RESULT_UNKNOWN"); }
}

async function changeProfile(owner: string, bearer: string, path: string, id: string, actor: string, input: EmployeeProfileChange, signal?: AbortSignal): Promise<EmployeeProfileEvent> {
  const change = normalizeEmployeeProfileChange(input);
  if (!isIdentityActorId(actor)) throw invalidQuery();
  const result = await privateOwnerRequest(owner, employeePath(path, id), bearer, "PATCH", change, signal);
  return parseEmployeeProfileChangeReceipt(result, id, actor, change);
}

async function listProfileChanges(owner: string, bearer: string, path: string, id: string, beforeVersion?: number, signal?: AbortSignal): Promise<EmployeeProfileHistory> {
  const query = employeeHistoryQuery(beforeVersion);
  const result = await privateOwnerRequest(owner, employeePath(path, id) + query, bearer, "GET", undefined, signal, [200], 256 * 1024);
  return parseEmployeeProfileHistory(result, id, beforeVersion);
}

export const changeCompanyEmployeeProfile = (owner: string, bearer: string, id: string, actor: string, input: EmployeeProfileChange, signal?: AbortSignal) =>
  changeProfile(owner, bearer, dshOperations.changeCompanyEmployeeProfile.path, id, actor, input, signal);
export const listCompanyEmployeeProfileChanges = (owner: string, bearer: string, id: string, beforeVersion?: number, signal?: AbortSignal) =>
  listProfileChanges(owner, bearer, dshOperations.listCompanyEmployeeProfileChanges.path, id, beforeVersion, signal);
export const changeMerchantEmployeeProfile = (owner: string, bearer: string, store: string, id: string, actor: string, input: EmployeeProfileChange, signal?: AbortSignal) =>
  changeProfile(owner, bearer, merchantEmployeePath(dshOperations.changeMerchantEmployeeProfile.path, store), id, actor, input, signal);
export const listMerchantEmployeeProfileChanges = (owner: string, bearer: string, store: string, id: string, beforeVersion?: number, signal?: AbortSignal) =>
  listProfileChanges(owner, bearer, merchantEmployeePath(dshOperations.listMerchantEmployeeProfileChanges.path, store), id, beforeVersion, signal);

/** One browser employee directory, scoped once to the actual employer and current Identity family. */
export function createBrowserEmployees(identityOrigin: string, origin: string, session: BrowserIdentitySession,
  scope: Readonly<{ kind: "company" } | { kind: "merchant"; storeId: string }>) {
  const company = scope.kind === "company";
  const store = scope.kind === "merchant" ? scope.storeId : undefined;
  const { execute, session: admitted } = createBrowserDshAccess(identityOrigin, origin, session, [company ? "operator" : "merchant"]);
  if (!company && !isPublicId(store)) throw invalidQuery();
  const operations = company ? {
    list: "listCompanyEmployees", detail: "getCompanyEmployee", audit: "getCompanyEmployeeRegistrationAudit",
    register: "registerCompanyEmployee", correct: "changeCompanyEmployeeProfile", history: "listCompanyEmployeeProfileChanges",
  } as const : {
    list: "listMerchantEmployees", detail: "getMerchantEmployee", audit: "getMerchantEmployeeRegistrationAudit",
    register: "registerMerchantEmployee", correct: "changeMerchantEmployeeProfile", history: "listMerchantEmployeeProfileChanges",
  } as const;
  const path = (op: typeof operations[keyof typeof operations]) =>
    store === undefined ? dshOperations[op].path : merchantEmployeePath(dshOperations[op].path, store);
  function detail(employeeId: string, signal: AbortSignal) {
    const id = operations.detail;
    return execute(signal, id, employeePath(path(id), employeeId), undefined, value => parseEmployeeDetail(value, employeeId));
  }
  function audit(employeeId: string, signal: AbortSignal) {
    const id = operations.audit;
    return execute(signal, id, employeePath(path(id), employeeId), undefined, value => parseEmployeeRegistrationAudit(value, employeeId));
  }
  return {
    list(signal: AbortSignal, cursor?: string, endState?: EmployeeEndState) {
      const query = employeePageQuery(cursor, endState);
      const id = operations.list;
      return execute(signal,id,path(id)+query,undefined,value=>parseEmployeePage(value,cursor,endState));
    },
    detail,
    audit,
    async detailWithAudit(employeeId: string, signal: AbortSignal, current: (expiresAt?: number) => void) {
      const now = createIdentityExpiryClock();
      function requireEvidence(expiresAt?: number) {
        signal.throwIfAborted();
        current(expiresAt);
        signal.throwIfAborted();
        if (expiresAt !== undefined && (!Number.isSafeInteger(expiresAt) || expiresAt <= now())) {
          throw new DshPublicError(0, "OWNER_RESPONSE_STALE");
        }
      }
      requireEvidence();
      const employee = await detail(employeeId, signal);
      requireEvidence(employee.expiresAt);
      const registration = await audit(employeeId, signal);
      const expiresAt = Math.min(employee.expiresAt, registration.expiresAt);
      requireEvidence(expiresAt);
      return Object.freeze({ value: Object.freeze({ employee: employee.value, audit: registration.value }), expiresAt });
    },
    register(input:EmployeeRegistration,signal:AbortSignal) {
      const id=operations.register;
      return execute(signal,id,path(id),prepareRegistration(input),registrationReceipt);
    },
    correct(employeeId:string,input:EmployeeProfileChange,signal:AbortSignal) {
      const id=operations.correct,change=normalizeEmployeeProfileChange(input);
      return execute(signal,id,employeePath(path(id),employeeId),change,value=>parseEmployeeProfileChangeReceipt(value,employeeId,admitted.actorId,change));
    },
    history(employeeId:string,signal:AbortSignal,beforeVersion?:number) {
      const query = employeeHistoryQuery(beforeVersion);
      const id=operations.history;
      return execute(signal,id,employeePath(path(id),employeeId)+query,undefined,
        value=>parseEmployeeProfileHistory(value,employeeId,beforeVersion),256*1024);
    },
  };
}
