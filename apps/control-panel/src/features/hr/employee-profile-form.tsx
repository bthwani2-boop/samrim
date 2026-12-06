"use client";
import { createBrowserEmployees, DshPublicError, dshDevelopmentBrowserOrigin, type EmployeeProfileChange, type EmployeeRecord, normalizeEmployeeProfileChange } from "@bthwani/dsh";
import { createHttpDeadline } from "@bthwani/http-json";
import { type BrowserIdentitySession, identityDevelopmentBrowserOrigin, isIdentityPermissionDenied, isIdentitySessionContextLost } from "@bthwani/identity";
import { type FormEvent, useLayoutEffect, useRef, useState } from "react";
import { useOperatorSession } from "../session/operator-session-context";
import styles from "./employees.module.css";

type ProfileCorrectionOutcome = "confirmed" | "denied" | "conflict" | "invalid" | "unknown";
const labels = { displayName: "الاسم الكامل", department: "القسم", jobTitle: "المسمى الوظيفي" } as const;
const messages: Record<ProfileCorrectionOutcome, string> = {
  confirmed: "أكد DSH التصحيح. اقرأ السجل من جديد للتحقق من الإصدار الحالي.",
  denied: "تعذر تأكيد التصحيح؛ لم تعد الصلاحية أو السجل متاحين. أعد فتح الصفحة.",
  conflict: "تعارض الإصدار أو البيانات. حدّث الصفحة وراجع سجل التغييرات.",
  invalid: "راجع البيانات والسبب.",
  unknown: "لم تتأكد النتيجة. أعد إرسال البيانات نفسها أو اقرأ سجل التغييرات لدى DSH.",
};

export default function EmployeeProfileForm({ employee, session }: Readonly<{ employee: EmployeeRecord; session: BrowserIdentitySession }>) {
  const workspace = useOperatorSession();
  const [draft, setDraft] = useState<EmployeeProfileChange>({ expectedVersion: employee.version,
    profile: { displayName: employee.displayName, department: employee.department, jobTitle: employee.jobTitle }, reason: "" });
  const [pending, setPending] = useState(false);
  const [outcome, setOutcome] = useState<ProfileCorrectionOutcome | null>(null);
  const lifetime = useRef<AbortController | null>(null);
  const request = useRef<AbortController | null>(null);
  const original = useRef<EmployeeProfileChange | null>(null);
  useLayoutEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => {
      controller.abort();
      request.current?.abort();
      request.current = null;
      lifetime.current = null;
    };
  }, []);
  const terminal = outcome === "confirmed" || outcome === "denied" || outcome === "conflict";
  const admitted = workspace.status === "verified" &&
    workspace.access.session.actorId === session.actorId &&
    workspace.access.session.familyId === session.familyId && workspace.access.grants.includes("hr");

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const view = lifetime.current;
    if (!admitted || !view || view.signal.aborted || request.current || terminal) return;
    const recovering = original.current !== null;
    let command: EmployeeProfileChange;
    try {
      command = original.current ?? normalizeEmployeeProfileChange(draft);
      if (command.expectedVersion !== employee.version) throw new Error("Stale employee projection");
    } catch {
      setOutcome(recovering ? "unknown" : "invalid");
      return;
    }
    original.current = command;
    setDraft(command);
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    const signal = AbortSignal.any([view.signal, controller.signal, AbortSignal.timeout(10000)]);
    const deadline = createHttpDeadline(10000);
    const current = () => !signal.aborted && deadline.remaining() > 0;
    let result: ProfileCorrectionOutcome = "unknown";
    try {
      if (!current()) throw new Error("OPERATION_RESULT_UNKNOWN");
      await createBrowserEmployees(identityDevelopmentBrowserOrigin, dshDevelopmentBrowserOrigin, session, { kind: "company" })
        .correct(employee.id, command, signal);
      if (current()) result = "confirmed";
    } catch (error) {
      if (current()) {
        if (isIdentitySessionContextLost(error) || isIdentityPermissionDenied(error)) result = "denied";
        else if (error instanceof DshPublicError) {
          if ((error.status === 401 && error.code === "UNAUTHENTICATED") ||
              (error.status === 403 && error.code === "EMPLOYEE_SCOPE_FORBIDDEN") ||
              (error.status === 404 && error.code === "EMPLOYEE_NOT_FOUND")) result = "denied";
          else if (!recovering && error.status === 409 && error.code === "EMPLOYEE_PROFILE_CONFLICT") result = "conflict";
          else if (!recovering && error.status === 400 && error.code === "EMPLOYEE_PROFILE_INVALID") result = "invalid";
        }
      }
    } finally {
      if (lifetime.current === view && request.current === controller && !view.signal.aborted) {
        request.current = null;
        if (result === "confirmed" || result === "invalid" || result === "conflict") original.current = null;
        setPending(false);
        setOutcome(result);
      }
      controller.abort();
    }
  }
  const editable = admitted && !pending && !terminal && original.current === null;
  return <form aria-labelledby="employee-profile-heading" onSubmit={save} className={styles.registration}>
    <h2 id="employee-profile-heading">تصحيح الملف الوظيفي — الإصدار {employee.version}</h2>
    {outcome !== "denied" && <fieldset className={styles.fields} disabled={!admitted || pending || terminal}>
      {(Object.keys(labels) as (keyof typeof labels)[]).map(name => <label key={name}>{labels[name]}
        <input required value={draft.profile[name]} readOnly={!editable} onChange={e => { if (editable) setDraft(current => ({ ...current, profile: { ...current.profile, [name]: e.target.value } })); }} />
      </label>)}
      <label>سبب التصحيح<input required value={draft.reason} readOnly={!editable} onChange={e => { if (editable) setDraft(current => ({ ...current, reason: e.target.value })); }} /></label>
      <button type="submit">{pending ? "جارٍ التأكيد…" : outcome === "unknown" ? "إعادة تأكيد التصحيح نفسه" : "حفظ التصحيح"}</button>
    </fieldset>}
    {outcome && <p role="status">{messages[outcome]}</p>}
    {outcome && <a href={"/hr/employees/" + employee.id}>قراءة السجل من جديد</a>}
  </form>;
}
