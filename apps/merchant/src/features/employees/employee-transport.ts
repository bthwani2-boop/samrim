import { changeMerchantEmployeeProfile, createBrowserEmployees, DshPublicError, type EmployeeEndState, type EmployeeProfileChange, type EmployeeRegistration, getMerchantEmployee, getMerchantEmployeeRegistrationAudit, isCompanyEmployeeId, isPublicId, listMerchantEmployeeProfileChanges, listMerchantEmployees, normalizeEmployeeProfileChange, registerMerchantEmployee, validEmployeeEndState, validEmployeeRegistration } from "@bthwani/dsh";
import { executeMerchantDshOperation } from "../access/admission-transport";
import type { MerchantSession } from "../access/entry-access";

function requireScope(actorId: string, storeId: string, signal: AbortSignal, id?: string) {
  if (!actorId || !isPublicId(storeId) || (id !== undefined && !isCompanyEmployeeId(id))) throw new DshPublicError(400, "EMPLOYEE_QUERY_INVALID");
  signal.throwIfAborted();
}
function employeeFactory(storeId: string) {
  return (identity: Parameters<typeof createBrowserEmployees>[0], dsh: Parameters<typeof createBrowserEmployees>[1], session: Parameters<typeof createBrowserEmployees>[2]) =>
    createBrowserEmployees(identity, dsh, session, { kind: "merchant", storeId });
}
export async function readEmployees(actorId: string, storeId: string, signal: AbortSignal, cursor?: string, endState?: EmployeeEndState, session?: MerchantSession) {
  requireScope(actorId, storeId, signal);
  if ((cursor !== undefined && !isCompanyEmployeeId(cursor)) || (endState !== undefined && !validEmployeeEndState(endState))) throw new DshPublicError(400, "EMPLOYEE_QUERY_INVALID");
  return executeMerchantDshOperation(actorId, signal, session, false, employeeFactory(storeId),
    owner => owner.list(signal, cursor, endState),
    (bearer, origin) => listMerchantEmployees(origin, bearer, storeId, cursor, signal, endState));
}
export async function readEmployeeDetail(actorId: string, storeId: string, id: string, signal: AbortSignal, session?: MerchantSession) {
  requireScope(actorId, storeId, signal, id);
  return executeMerchantDshOperation(actorId, signal, session, false, employeeFactory(storeId), async (owner, current) => {
    const employee = await owner.detail(id, signal);
    current();
    const audit = await owner.audit(id, signal);
    signal.throwIfAborted();
    return { value: { employee: employee.value, audit: audit.value } };
  }, async (bearer, origin, current) => {
    const employee = await getMerchantEmployee(origin, bearer, storeId, id, signal);
    current();
    const audit = await getMerchantEmployeeRegistrationAudit(origin, bearer, storeId, id, signal);
    return { employee, audit };
  });
}
export async function saveEmployee(actorId: string, storeId: string, input: EmployeeRegistration, signal: AbortSignal, session?: MerchantSession) {
  requireScope(actorId, storeId, signal);
  if (!validEmployeeRegistration(input)) throw new DshPublicError(400, "EMPLOYEE_QUERY_INVALID");
  return executeMerchantDshOperation(actorId, signal, session, true, employeeFactory(storeId),
    owner => owner.register(input, signal),
    (bearer, origin) => registerMerchantEmployee(origin, bearer, storeId, input, signal));
}
export async function readEmployeeHistory(actorId: string, storeId: string, id: string, signal: AbortSignal, beforeVersion?: number, session?: MerchantSession) {
  requireScope(actorId, storeId, signal, id);
  if (beforeVersion !== undefined && (!Number.isSafeInteger(beforeVersion) || beforeVersion < 2)) throw new DshPublicError(400, "EMPLOYEE_QUERY_INVALID");
  return executeMerchantDshOperation(actorId, signal, session, false, employeeFactory(storeId),
    owner => owner.history(id, signal, beforeVersion),
    (bearer, origin) => listMerchantEmployeeProfileChanges(origin, bearer, storeId, id, beforeVersion, signal));
}
export async function correctEmployeeProfile(actorId: string, storeId: string, id: string, input: EmployeeProfileChange, signal: AbortSignal, session?: MerchantSession) {
  requireScope(actorId, storeId, signal, id);
  const change = normalizeEmployeeProfileChange(input);
  return executeMerchantDshOperation(actorId, signal, session, true, employeeFactory(storeId),
    owner => owner.correct(id, change, signal),
    (bearer, origin) => changeMerchantEmployeeProfile(origin, bearer, storeId, id, actorId, change, signal));
}
