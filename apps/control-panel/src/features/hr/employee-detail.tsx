"use client";

import { type CompanyEmployeeRegistrationAudit, createBrowserEmployees, DshPublicError, dshDevelopmentBrowserOrigin, type EmployeeProfileHistory, isCompanyEmployeeId, isDshSafeVersionCursor } from "@bthwani/dsh";
import { captureJsonRecord } from "@bthwani/http-json";
import type { BrowserOperatorWorkspaceAccess } from "@bthwani/identity";
import { identityDevelopmentBrowserOrigin } from "@bthwani/identity";
import Link from "next/link";
import shellStyles from "../operator-shell/operator-shell.module.css";
import WorkspaceUnavailable from "../operator-shell/workspace-unavailable";
import { OperatorOwnerView } from "../session/operator-owner-view";
import EmployeeProfileForm from "./employee-profile-form";
import styles from "./employees.module.css";

async function load({ id, searchParams }: Readonly<{ id: string; searchParams: Promise<Record<string, string | string[] | undefined>> }>, browserAccess: BrowserOperatorWorkspaceAccess, signal: AbortSignal) {
  if (!browserAccess.grants.includes("hr")) return <WorkspaceUnavailable title="ملف الموظف" description="لا توجد صلاحية حالية." reason="access-unverified" />;
  const owner = createBrowserEmployees(identityDevelopmentBrowserOrigin, dshDevelopmentBrowserOrigin, browserAccess.session, { kind: "company" });
  const actorId = browserAccess.session.actorId;
  if (!isCompanyEmployeeId(id)) return <UnavailableRecord message="معرّف سجل الموظف غير صالح." />;
  const query = captureJsonRecord(await searchParams, [], ["beforeVersion"]);
  const beforeVersion = query?.beforeVersion;
  if (!query || (beforeVersion !== undefined && (!isDshSafeVersionCursor(beforeVersion) || Number(beforeVersion) < 2))) {
    return <UnavailableRecord message="مؤشر سجل التغييرات غير صالح." />;
  }
  const cursor = beforeVersion === undefined ? undefined : Number(beforeVersion);
  // Read the optional event first. The final employee read must re-establish
  // current HR authority before either record can be displayed, including
  // during a mixed-version rollout where the audit operation is unavailable.
  let registration: CompanyEmployeeRegistrationAudit | undefined;
  let registrationMessage = "تعذّرت قراءة حدث التسجيل من DSH.";
  try {
    registration = (await owner.audit(id, signal)).value;
  } catch (error) {
    if (error instanceof DshPublicError) {
      if (error.status === 401 || error.status === 403) {
        return <UnavailableRecord message="انتهت الجلسة أو تغيرت صلاحية الموارد البشرية." />;
      }
      if (error.status === 404 && error.code === "EMPLOYEE_NOT_FOUND") {
        registrationMessage = "لا يوجد حدث تسجيل مثبت لهذا السجل.";
      }
    }
  }
  let history: EmployeeProfileHistory | undefined;

  try {
    history = (await owner.history(id, signal, cursor)).value;
  } catch (error) {
    if (error instanceof DshPublicError && [401, 403].includes(error.status)) return <UnavailableRecord message="انتهت صلاحية الموارد البشرية." />;
  }
  let record: Awaited<ReturnType<typeof owner.detail>>["value"];
  try {
    record = (await owner.detail(id, signal)).value;
  } catch (error) {
    if (error instanceof DshPublicError) {
      if (error.status === 404 && error.code === "EMPLOYEE_NOT_FOUND") return <UnavailableRecord message="سجل الموظف غير موجود." />;
      if (error.status === 401 || error.status === 403) return <UnavailableRecord message="انتهت الجلسة أو تغيرت صلاحية الموارد البشرية." />;
    }
    return <UnavailableRecord message="تعذّرت قراءة سجل الموظف من DSH." />;
  }
  return (
    <main className={shellStyles.workspace} aria-labelledby="employee-heading">
      <Link prefetch={false} href="/hr/employees">موظفو بثواني</Link>
      <h1 id="employee-heading">{record.displayName}</h1>
      <dl className={styles.details}>
        <dt>القسم</dt><dd>{record.department}</dd>
        <dt>المسمى الوظيفي</dt><dd>{record.jobTitle}</dd>
        <dt>بدء العمل</dt><dd><time dir="ltr" dateTime={record.startDate}>{record.startDate}</time></dd>
        {record.endDate ? <><dt>انتهاء العمل</dt><dd><time dir="ltr" dateTime={record.endDate}>{record.endDate}</time></dd></> : null}
        <dt>معرّف سجل الموظف</dt><dd><code dir="ltr">{record.id}</code></dd>
      </dl>
      <EmployeeProfileForm key={actorId + ":" + record.id + ":" + record.version} employee={record}
        session={browserAccess.session} />
      <section aria-labelledby="employee-profile-history">
        <h2 id="employee-profile-history">سجل تصحيحات الملف الوظيفي</h2>
        {history ? history.items.length ? history.items.map(event => <article key={event.version}>
          <h3>الإصدار {event.version}</h3>
          <p>{event.reason} — <time dateTime={event.recordedAt}>{event.recordedAt}</time></p>
          <p>المنفذ: <code dir="ltr">{event.changedByActorId}</code></p>
          <p>السابق: {event.before.displayName} · {event.before.department} · {event.before.jobTitle}</p>
          <p>اللاحق: {event.after.displayName} · {event.after.department} · {event.after.jobTitle}</p>
        </article>) : <p>لا توجد تصحيحات مسجلة.</p> : <p role="status">تعذرت قراءة سجل التصحيحات.</p>}
        {history?.nextBeforeVersion && <Link prefetch={false} href={"/hr/employees/" + record.id + "?beforeVersion=" + history.nextBeforeVersion}>التغييرات الأقدم</Link>}
        {beforeVersion !== undefined && <Link prefetch={false} href={"/hr/employees/" + record.id}>أحدث التغييرات</Link>}
      </section>
      <section aria-labelledby="employee-registration-heading">
        <h2 id="employee-registration-heading">سجل إنشاء الموظف</h2>
        {registration ? <dl className={styles.details}>
          <dt>معرّف منفذ التسجيل</dt><dd><code dir="ltr">{registration.registeredByActorId}</code></dd>
          <dt>وقت التسجيل (UTC)</dt><dd><time dir="ltr" dateTime={registration.recordedAt}>{registration.recordedAt}</time></dd>
        </dl> : <p role="status">{registrationMessage}</p>}
      </section>
    </main>
  );
}

function UnavailableRecord({ message }: Readonly<{ message: string }>) {
  return <main className={shellStyles.workspace}><h1>ملف الموظف</h1><p role="alert">{message}</p>
    <Link prefetch={false} href="/hr/employees">موظفو بثواني</Link></main>;
}

export default function EmployeeDetail(props: Parameters<typeof load>[0]) { return <OperatorOwnerView input={props} load={load} />; }
