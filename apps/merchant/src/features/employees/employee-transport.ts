import { changeMerchantEmployeeProfile, createBrowserEmployees, DshPublicError, type EmployeeEndState, type EmployeeProfileChange, type EmployeeRegistration, getMerchantEmployee, getMerchantEmployeeRegistrationAudit, isCompanyEmployeeId, isPublicId, listMerchantEmployeeProfileChanges, listMerchantEmployees, normalizeEmployeeProfileChange, registerMerchantEmployee, validEmployeeEndState, validEmployeeRegistration } from "@bthwani/dsh";
import { Platform } from "react-native";
import { withNativeMerchantSession } from "../access/admission-transport";
import { merchantBrowserOrigins } from "../access/browser-owner-configuration.ts";
import { type MerchantSession, requireMerchantBrowserSession } from "../access/entry-access";

function requireScope(actorId:string,storeId:string,signal:AbortSignal,id?:string){
  if(!actorId||!isPublicId(storeId)||(id!==undefined&&!isCompanyEmployeeId(id)))throw new DshPublicError(400,"EMPLOYEE_QUERY_INVALID");
  signal.throwIfAborted();
}
export async function readEmployees(actorId:string,storeId:string,signal:AbortSignal,cursor?:string,endState?:EmployeeEndState,session?:MerchantSession){
  requireScope(actorId,storeId,signal);
  if((cursor!==undefined&&!isCompanyEmployeeId(cursor))||(endState!==undefined&&!validEmployeeEndState(endState)))throw new DshPublicError(400,"EMPLOYEE_QUERY_INVALID");
  if(Platform.OS!=="web")return withNativeMerchantSession("dsh", signal,(bearer,origin)=>listMerchantEmployees(origin,bearer,storeId,cursor,signal,endState),actorId);
  const { identity, dsh } = merchantBrowserOrigins();
  return (await createBrowserEmployees(identity, dsh, requireMerchantBrowserSession(actorId, session), {kind:"merchant",storeId}).list(signal,cursor,endState)).value;
}
export async function readEmployeeDetail(actorId:string,storeId:string,id:string,signal:AbortSignal,session?:MerchantSession){
  requireScope(actorId,storeId,signal,id);
  if(Platform.OS!=="web")return withNativeMerchantSession("dsh", signal,async(bearer,origin)=>{
    const employee=await getMerchantEmployee(origin,bearer,storeId,id,signal);
    const audit=await getMerchantEmployeeRegistrationAudit(origin,bearer,storeId,id,signal);
    return {employee,audit};
  },actorId);
  const { identity, dsh } = merchantBrowserOrigins();
  const owner=createBrowserEmployees(identity, dsh, requireMerchantBrowserSession(actorId, session), {kind:"merchant",storeId});
  const employee=await owner.detail(id,signal),audit=await owner.audit(id,signal);
  signal.throwIfAborted();
  return {employee:employee.value,audit:audit.value};
}
export async function saveEmployee(actorId:string,storeId:string,input:EmployeeRegistration,signal:AbortSignal,session?:MerchantSession){
  requireScope(actorId,storeId,signal);
  if(!validEmployeeRegistration(input))throw new DshPublicError(400,"EMPLOYEE_QUERY_INVALID");
  if(Platform.OS!=="web")return withNativeMerchantSession("dsh", signal,(bearer,origin)=>registerMerchantEmployee(origin,bearer,storeId,input,signal),actorId,true);
  const { identity, dsh } = merchantBrowserOrigins();
  return (await createBrowserEmployees(identity, dsh, requireMerchantBrowserSession(actorId, session), {kind:"merchant",storeId}).register(input,signal)).value;
}
export async function readEmployeeHistory(actorId:string,storeId:string,id:string,signal:AbortSignal,beforeVersion?:number,session?:MerchantSession){
  requireScope(actorId,storeId,signal,id);
  if(beforeVersion!==undefined&&(!Number.isSafeInteger(beforeVersion)||beforeVersion<2))throw new DshPublicError(400,"EMPLOYEE_QUERY_INVALID");
  if(Platform.OS!=="web")return withNativeMerchantSession("dsh", signal,(bearer,origin)=>listMerchantEmployeeProfileChanges(origin,bearer,storeId,id,beforeVersion,signal),actorId);
  const { identity, dsh } = merchantBrowserOrigins();
  return (await createBrowserEmployees(identity, dsh, requireMerchantBrowserSession(actorId, session), {kind:"merchant",storeId}).history(id,signal,beforeVersion)).value;
}
export async function correctEmployeeProfile(actorId:string,storeId:string,id:string,input:EmployeeProfileChange,signal:AbortSignal,session?:MerchantSession){
  requireScope(actorId,storeId,signal,id);
  const change=normalizeEmployeeProfileChange(input);
  if(Platform.OS!=="web")return withNativeMerchantSession("dsh", signal,(bearer,origin)=>changeMerchantEmployeeProfile(origin,bearer,storeId,id,actorId,change,signal),actorId,true);
  const { identity, dsh } = merchantBrowserOrigins();
  return (await createBrowserEmployees(identity, dsh, requireMerchantBrowserSession(actorId, session), {kind:"merchant",storeId}).correct(id,change,signal)).value;
}
