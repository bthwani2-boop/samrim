import { createBrowserStoreAvailability, dshDevelopmentBrowserOrigin, formatStoreScheduleMinute, publicIdInputPattern, type StoreOperationalAvailability } from "@bthwani/dsh";
import type { BrowserOperatorWorkspaceAccess } from "@bthwani/identity";
import { identityDevelopmentBrowserOrigin } from "@bthwani/identity";
import { useMemo } from "react";
import { useRouteQuery } from "../../../../src/features/navigation/route-query";
import { parseStoreAvailabilityQuery } from "../../../../src/features/operations/store-availability-query";
import StorePauseForm from "../../../../src/features/operations/store-pause-form";
import styles from "../../../../src/features/operator-shell/operator-shell.module.css";
import WorkspaceUnavailable from "../../../../src/features/operator-shell/workspace-unavailable";
import { OperatorOwnerView } from "../../../../src/features/session/operator-owner-view";


const weekdays = ["الأحد", "الإثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"];

async function load({
  searchParams,
}: Readonly<{ searchParams: Record<string, string | string[] | undefined> }>, browserAccess: BrowserOperatorWorkspaceAccess, signal: AbortSignal) {
  const access = { ...browserAccess.session, grants: browserAccess.grants };
  if (!access?.grants.includes("operations")) {
    return <WorkspaceUnavailable title="إتاحة المتجر التشغيلية" description="تتطلب قراءة بيانات التشغيل صلاحية العمليات الحالية." reason="access-unverified" />;
  }

  const storeId = parseStoreAvailabilityQuery(searchParams);
  const owner = dshDevelopmentBrowserOrigin;
  let snapshot: StoreOperationalAvailability | null = null;
  let message = "";
  if (storeId === null) {
    message = "معرّف المتجر أو معاملات الرابط غير صالحة. أعد البحث.";
  } else if (storeId) {

    if (!owner) {
      message = "اتصال DSH المعزول غير مهيأ؛ لا يمكن عرض بيانات التشغيل.";
    } else {
      try {
        snapshot = (await createBrowserStoreAvailability(identityDevelopmentBrowserOrigin, owner, browserAccess.session).read(storeId, signal)).value;
      } catch {
        message = "رفض المالك قراءة المتجر أو تعذّر الاتصال. لا تُعرض بيانات تشغيل غير مؤكدة.";
      }
    }
  }

  return (
    <main className={styles.workspace} aria-labelledby="availability-inspector-heading">
      <h1 id="availability-inspector-heading">إتاحة المتجر التشغيلية</h1>
      <p>راجع جدول تشغيل المتجر وأوقف استقبال الطلبات مؤقتًا عند الحاجة.</p>
      <form action="/operations/store-availability" method="get" style={{
        display: "flex", gap: "0.75rem", flexWrap: "wrap", alignItems: "end", marginBlock: "1rem",
      }}>
        <label style={{ display: "grid", gap: "0.25rem", flex: "1 1 15rem" }}>
          معرّف المتجر في DSH
          <input name="storeId" aria-label="معرّف المتجر" required
            maxLength={64} pattern={publicIdInputPattern}
            defaultValue={storeId ?? ""} placeholder="معرّف متجر فعلي"
            style={{ minHeight: 44, width: "100%" }} />
        </label>
        <button type="submit" style={{ minHeight: 44, paddingInline: "1rem", cursor: "pointer" }}>
          قراءة الحالة الحالية
        </button>
      </form>
      {!storeId && !message ? <p role="status">حدد متجرًا لقراءة جدول تشغيله الحالي.</p> : null}
      {message ? <p role="alert">{message}</p> : null}
      {snapshot && (
        <section aria-labelledby="availability-current-heading">
          <h2 id="availability-current-heading">الحالة الحالية المؤكدة</h2>
          <p>المتجر: <code dir="ltr">{snapshot.storeId}</code> — الإصدار: {snapshot.version}</p>
          <p>المنطقة الزمنية: <code dir="ltr">{snapshot.timezone}</code></p>
          <p>مدة التجهيز: {snapshot.preparationMinutes} دقيقة</p>
          <p>الإيقاف المؤقت حتى: {snapshot.pausedUntil ?? "لا يوجد إيقاف مؤقت"}</p>
          <h2>ساعات العمل المعتمدة</h2>
          {snapshot.weekly === null ? <p>لم يُحدد جدول أسبوعي لدى المالك.</p> : snapshot.weekly.length === 0 ?
            <p>المتجر مغلق طوال الأسبوع بحسب السجل الحالي.</p> : (
              <ul className={styles.sectionGrid}>
                {snapshot.weekly.map(period => (
                  <li key={`${period.weekday}-${period.opens}-${period.closes}`} className={styles.sectionCard}>
                    <strong>{weekdays[period.weekday] ?? "يوم غير معروف"}</strong>
                    <span dir="ltr">{formatStoreScheduleMinute(period.opens)} – {formatStoreScheduleMinute(period.closes)}</span>
                  </li>
                ))}
              </ul>
            )}
          <p>سبب التعديل المسجل: {snapshot.reason}</p>
          <p>آخر تعديل بواسطة صاحب الصلاحية لدى المالك: <code dir="ltr">{snapshot.actingActorId}</code></p>
          {snapshot.weekly !== null ? (
            <StorePauseForm key={JSON.stringify([access.actorId, access.familyId, snapshot.storeId, snapshot.version])}
              snapshot={snapshot} session={browserAccess.session} />
          ) : null}
        </section>
      )}
    </main>
  );
}

export default function StoreOperationalInspector() { const searchParams = useRouteQuery(); const input = useMemo(() => ({ searchParams }), [searchParams]); return <OperatorOwnerView input={input} load={load} />; }
