"use client";
import type { EmployeeProfileChange, EmployeeRecord } from "@bthwani/dsh";
import { type FormEvent, useLayoutEffect, useRef, useState } from "react";
import type { ProfileCorrectionOutcome } from "./correct-employee-profile-action";
import styles from "./employees.module.css";

const labels = { displayName: "الاسم الكامل", department: "القسم", jobTitle: "المسمى الوظيفي" } as const;
const messages: Record<ProfileCorrectionOutcome, string> = {
  confirmed: "أكد DSH التصحيح. حدّث الصفحة لقراءة الإصدار الجديد.",
  denied: "لم تعد الصلاحية أو السجل متاحين. أعد فتح الصفحة.",
  conflict: "تعارض الإصدار أو البيانات. حدّث الصفحة وراجع سجل التغييرات.",
  invalid: "راجع البيانات والسبب.",
  unknown: "لم تتأكد النتيجة. أعد إرسال البيانات نفسها أو اقرأ السجل من جديد.",
};

export default function EmployeeProfileForm({ employee, submit }: Readonly<{ employee: EmployeeRecord; submit: (draft: EmployeeProfileChange) => Promise<ProfileCorrectionOutcome> }>) {
  const [draft, setDraft] = useState<EmployeeProfileChange>({ expectedVersion: employee.version,
    profile: { displayName: employee.displayName, department: employee.department, jobTitle: employee.jobTitle }, reason: "" });
  const [pending, setPending] = useState(false);
  const [outcome, setOutcome] = useState<ProfileCorrectionOutcome | null>(null);
  const lifetime = useRef<AbortController | null>(null);
  const inFlight = useRef(false);
  useLayoutEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => { controller.abort(); lifetime.current = null; };
  }, []);
  const terminal = outcome === "confirmed" || outcome === "denied" || outcome === "conflict";
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const session = lifetime.current;
    if (!session || session.signal.aborted || inFlight.current || terminal) return;
    inFlight.current = true;
    setPending(true);
    let result: ProfileCorrectionOutcome;
    try { result = await submit(draft); } catch { result = "unknown"; }
    if (session.signal.aborted || lifetime.current !== session) return;
    inFlight.current = false;
    setPending(false);
    setOutcome(result);
  }
  return <form onSubmit={save} className={styles.registration}>
    <h2>تصحيح الملف الوظيفي — الإصدار {employee.version}</h2>
    <fieldset className={styles.fields} disabled={pending || terminal}>
      {(Object.keys(labels) as (keyof typeof labels)[]).map(name => <label key={name}>{labels[name]}
        <input required value={draft.profile[name]} readOnly={outcome === "unknown"} onChange={e => setDraft(current => ({ ...current, profile: { ...current.profile, [name]: e.target.value } }))} />
      </label>)}
      <label>سبب التصحيح<input required value={draft.reason} readOnly={outcome === "unknown"} onChange={e => setDraft(current => ({ ...current, reason: e.target.value }))} /></label>
      <button type="submit">{pending ? "جارٍ التأكيد…" : outcome === "unknown" ? "إعادة تأكيد التصحيح نفسه" : "حفظ التصحيح"}</button>
    </fieldset>
    {outcome && <p role="status">{messages[outcome]}</p>}
    {outcome && <a href={"/hr/employees/" + employee.id}>قراءة السجل من جديد</a>}
  </form>;
}
