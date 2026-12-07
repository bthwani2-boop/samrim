"use client";

import { createBrowserEmployees, DshPublicError, dshDevelopmentBrowserOrigin, isCompanyEmployeeId, validEmployeeEndState } from "@bthwani/dsh";
import { captureJsonRecord } from "@bthwani/http-json";
import type { BrowserOperatorWorkspaceAccess } from "@bthwani/identity";
import { identityDevelopmentBrowserOrigin } from "@bthwani/identity";
import Link from "next/link";
import shellStyles from "../operator-shell/operator-shell.module.css";
import WorkspaceUnavailable from "../operator-shell/workspace-unavailable";
import { OperatorOwnerView } from "../session/operator-owner-view";
import EmployeeRegistration from "./employee-registration";
import styles from "./employees.module.css";

async function load({
  searchParams,
}: Readonly<{ searchParams: Promise<Record<string, string | string[] | undefined>> }>, browserAccess: BrowserOperatorWorkspaceAccess, signal: AbortSignal) {
  if (!browserAccess.grants.includes("hr")) return <WorkspaceUnavailable title="الموارد البشرية" description="لا توجد صلاحية حالية." reason="access-unverified" />;
  const owner = createBrowserEmployees(identityDevelopmentBrowserOrigin, dshDevelopmentBrowserOrigin, browserAccess.session, { kind: "company" });
  const { actorId, familyId } = browserAccess.session;
  const admitted = captureJsonRecord(await searchParams, [], ["cursor", "endState"]);
  const cursor = admitted?.cursor;
  const endState = admitted?.endState;
  if (!admitted || (cursor !== undefined && !isCompanyEmployeeId(cursor)) || (endState !== undefined && !validEmployeeEndState(endState))) {
    return <main className={shellStyles.workspace}><h1>موظفو بثواني</h1><p role="alert">رابط الصفحة غير صالح.</p>
      <Link prefetch={false} href="/hr/employees">صفحة الموظفين الأولى</Link></main>;
  }
  function pageHref(next?:string) {
    const params=new URLSearchParams();
    if(next)params.set("cursor",next);
    if(validEmployeeEndState(endState))params.set("endState",endState);
    return "/hr/employees"+(params.toString()?"?"+params.toString():"");
  }
  let page: Awaited<ReturnType<typeof owner.list>>["value"];
  try {
    page = (await owner.list(signal, cursor, endState)).value;
  } catch (error) {
    const denied = error instanceof DshPublicError && (error.status === 401 || error.status === 403);
    const description = denied ? "انتهت الجلسة أو تغيرت صلاحية الموارد البشرية."
      : error instanceof DshPublicError && error.status === 404 ? "مسار سجلات الموظفين غير مفعّل في خدمة DSH المتصلة."
      : error instanceof DshPublicError && error.status === 502 ? "وصل رد من DSH تعذّر التحقق منه."
      : "تعذّرت قراءة سجلات الموظفين من DSH.";
    if (cursor && !denied) {
      return <main className={shellStyles.workspace}>
        <h1>موظفو بثواني</h1>
        <p role="alert">{description}</p>
        <Link prefetch={false} href={pageHref()}>صفحة الموظفين الأولى</Link>
      </main>;
    }
    return <WorkspaceUnavailable title="الموظفون" reason={denied ? "access-unverified" : "read-unavailable"}
      description={description} />;
  }
  return (
    <main className={shellStyles.workspace} aria-labelledby="employees-heading">
      <h1 id="employees-heading">موظفو بثواني</h1>
      {!cursor ? <EmployeeRegistration key={JSON.stringify([actorId, familyId])} session={browserAccess.session} /> : null}
      <h2>سجلات الموظفين</h2>
      <nav className={styles.pagination} aria-label="تصفية سجلات الموظفين">
        <Link prefetch={false} href="/hr/employees" aria-current={endState===undefined?"page":undefined}>كل السجلات</Link>
        <Link prefetch={false} href="/hr/employees?endState=NO_END_DATE" aria-current={endState==="NO_END_DATE"?"page":undefined}>دون تاريخ انتهاء</Link>
        <Link prefetch={false} href="/hr/employees?endState=HAS_END_DATE" aria-current={endState==="HAS_END_DATE"?"page":undefined}>بتاريخ انتهاء</Link>
      </nav>
      {page.items.length === 0 ? <p role="status">{cursor ? "لا توجد سجلات أخرى." : endState ? "لا توجد سجلات مطابقة للتصفية." : "لم يُسجّل أي موظف حتى الآن."}</p> : (
        <div className={styles.tableScroll}>
          <table className={styles.table}>
            <thead><tr><th scope="col">الموظف</th><th scope="col">القسم</th><th scope="col">المسمى الوظيفي</th><th scope="col">الحالة</th></tr></thead>
            <tbody>{page.items.map(employee => (
              <tr key={employee.id}>
                <td><Link prefetch={false} href={`/hr/employees/${employee.id}`}>{employee.displayName}</Link></td>
                <td>{employee.department}</td><td>{employee.jobTitle}</td>
                <td>{employee.endDate ? "له تاريخ انتهاء" : "له سجل عمل مفتوح"}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
      {cursor || page.nextCursor ? (
        <nav className={styles.pagination} aria-label="صفحات الموظفين">
          {cursor ? <Link prefetch={false} href={pageHref()}>الصفحة الأولى</Link> : null}
          {page.nextCursor ? <Link prefetch={false} href={pageHref(page.nextCursor)}>الصفحة التالية</Link> : null}
        </nav>
      ) : null}
    </main>
  );
}

export default function EmployeesWorkspace(props: Parameters<typeof load>[0]) { return <OperatorOwnerView input={props} load={load} />; }
