import { createBrowserEmployees, type EmployeeRegistrationOutcome, employeeRegistrationErrorOutcome, normalizeEmployeeRegistrationDraft } from "@bthwani/dsh";
import type { BrowserIdentitySession } from "@bthwani/identity";
import { operatorOwnerOrigins } from "../session/operator-topology";

export type EmployeeRegistrationResult =
  | { status: "confirmed"; id: string; message: string }
  | { status: Exclude<EmployeeRegistrationOutcome, "confirmed">; message: string };

export async function registerEmployee(
  session: BrowserIdentitySession, operationId: string, form: FormData,
): Promise<EmployeeRegistrationResult> {
  const connection = createBrowserEmployees(operatorOwnerOrigins.identity, operatorOwnerOrigins.dsh, session, { kind: "company" });
  const text = (name: string) => {
    const value = form.get(name);
    return typeof value === "string" ? value : "";
  };
  try {
    const id = (await connection.register({
      operationId, ...normalizeEmployeeRegistrationDraft({ displayName: text("displayName"), department: text("department"),
        jobTitle: text("jobTitle"), startDate: text("startDate") }),
    }, AbortSignal.timeout(10000))).value;
    return { status: "confirmed", id, message: "تم تأكيد حفظ سجل الموظف لدى DSH." };
  } catch (error) {
    const status = employeeRegistrationErrorOutcome(error);
    if (status === "invalid") return { status, message: "راجع الاسم والقسم والمسمى الوظيفي وتاريخ بداية العمل." };
    if (status === "denied") return { status, message: "لم تعد الجلسة أو صلاحية الموظفين سارية." };
    if (status === "conflict") return { status, message: "استُخدم هذا الطلب ببيانات مختلفة. راجع قائمة الموظفين قبل إنشاء طلب جديد." };
    return { status: "unknown", message: "لم يصل تأكيد الحفظ من DSH. أعد إرسال الطلب الأصلي دون تعديل البيانات أو مغادرة الصفحة." };
  }
}
