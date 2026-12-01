"use server";
import { changeCompanyEmployeeProfile, DshPublicError, type EmployeeProfileChange } from "@bthwani/dsh";
import { employeeOwner } from "./employee-owner";

export type ProfileCorrectionOutcome = "confirmed" | "denied" | "conflict" | "invalid" | "unknown";

export async function correctEmployeeProfile(actorId: string, id: string, version: number, draft: EmployeeProfileChange): Promise<ProfileCorrectionOutcome> {
  const owner = await employeeOwner();
  if (owner.status !== "available" || owner.actorId !== actorId) return "denied";
  if (draft.expectedVersion !== version) return "invalid";
  try {
    await changeCompanyEmployeeProfile(owner.origin, owner.bearer, id, actorId, draft, AbortSignal.timeout(10000));
    return "confirmed";
  } catch (error) {
    if (error instanceof DshPublicError) {
      if ([401,403,404].includes(error.status)) return "denied";
      if (error.code === "EMPLOYEE_PROFILE_CONFLICT") return "conflict";
      if (error.code === "EMPLOYEE_PROFILE_INVALID") return "invalid";
    }
    return "unknown";
  }
}
