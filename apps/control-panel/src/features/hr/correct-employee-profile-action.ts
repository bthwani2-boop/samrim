import { createBrowserEmployees, DshPublicError, type EmployeeProfileChange } from "@bthwani/dsh";
import type { BrowserIdentitySession } from "@bthwani/identity";
import { operatorOwnerOrigins } from "../session/operator-topology";

export type ProfileCorrectionOutcome = "confirmed" | "denied" | "conflict" | "invalid" | "unknown";

export async function correctEmployeeProfile(session: BrowserIdentitySession, id: string, version: number, draft: EmployeeProfileChange): Promise<ProfileCorrectionOutcome> {
  const owner = createBrowserEmployees(operatorOwnerOrigins.identity, operatorOwnerOrigins.dsh, session, { kind: "company" });
  if (draft.expectedVersion !== version) return "invalid";
  try {
    await owner.correct(id, draft, AbortSignal.timeout(10000));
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
