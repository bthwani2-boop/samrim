import { dshDevelopmentBrowserOrigin, listPublicStores, listPublicVerticals, type PublicPage, type PublicStore, type PublicVertical, publicIdInputPattern, publicSearchInputPattern } from "@bthwani/dsh";
import type { BrowserOperatorWorkspaceAccess } from "@bthwani/identity";
import { useMemo } from "react";
import { Link } from "react-router";
import { publicSearchInputTitle } from "../../../../src/features/navigation/public-search-query";
import { useRouteQuery } from "../../../../src/features/navigation/route-query";
import styles from "../../../../src/features/operator-shell/operator-shell.module.css";
import WorkspaceUnavailable from "../../../../src/features/operator-shell/workspace-unavailable";
import { OperatorOwnerView } from "../../../../src/features/session/operator-owner-view";
import { parsePublicStoreBrowse, publicStoreDetailHref, publicStorePageHref } from "../../../../src/features/stores/public-store-query";


const orderabilityLabels: Record<PublicStore["orderabilityStatus"], string> = {
  OPEN_FOR_ORDERS: "مفتوح تشغيليًا — إتمام الطلب غير مفعّل من هذه الصفحة",
  CLOSED_BY_SCHEDULE: "مغلق حسب الجدول",
  PAUSED: "موقوف مؤقتًا",
  OPERATIONALLY_UNAVAILABLE: "غير متاح تشغيليًا",
};

async function load({
  searchParams,
}: Readonly<{ searchParams: Record<string, string | string[] | undefined> }>, browserAccess: BrowserOperatorWorkspaceAccess, signal: AbortSignal) {
  // The layout gate alone is not an authorization check for parallel RSC rendering.
  const access = { ...browserAccess.session, grants: browserAccess.grants };
  if (!access?.grants.includes("merchant")) {
    return <WorkspaceUnavailable title="المتاجر المنشورة" description="يتطلب هذا العرض صلاحية إدارة التجار الحالية." reason="access-unverified" />;
  }

  const scope = parsePublicStoreBrowse(searchParams);
  const owner = dshDevelopmentBrowserOrigin;
  let page: PublicPage<PublicStore> | null = null;
  let verticals: PublicPage<PublicVertical> | null = null;
  let error = "";
  let verticalsError = "";
  if (!scope) {
    error = "معاملات المدينة أو البحث أو الصفحة غير صالحة. أعد البحث من البداية.";
  } else if (scope.city && !owner) {
    error = "اتصال DSH المعزول غير مُهيأ للوحة التحكم. لا توجد بيانات مؤكدة.";
  } else if (scope.city && owner) {
    // Both reads come from DSH. A category outage must not suppress valid Store results.
    const [storesResult, verticalsResult] = await Promise.allSettled([
      listPublicStores(owner, scope.city, {
        ...(scope.query ? { query: scope.query } : {}),
        ...(scope.vertical ? { verticalId: scope.vertical } : {}),
        ...(scope.cursor ? { cursor: scope.cursor } : {}),
        limit: 20,
        signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      }),
      listPublicVerticals(owner, scope.city, { limit: 50, signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) }),
    ]);
    if (storesResult.status === "fulfilled") page = storesResult.value;
    else error = "تعذّر التحقق من المتاجر لدى DSH أو تغيرت الصفحة. أعد البحث من البداية.";
    if (verticalsResult.status === "fulfilled") verticals = verticalsResult.value;
    else verticalsError = "تعذّر تحميل خيارات أنواع النشاط؛ يمكن إدخال الرمز يدويًا.";
  }

  return (
    <main className={styles.workspace} aria-labelledby="public-stores-heading">
      <h1 id="public-stores-heading">المتاجر المنشورة للعملاء</h1>
      <p>قراءة مباشرة من DSH للمتاجر المعروضة في قناة السوق العامة فقط؛ لا تعرض
        المتاجر غير المنشورة أو علاقات DIRECT الخاصة أو صلاحيات التاجر الداخلية.</p>
      <p>هذا العرض للقراءة فقط، ولا يتيح تغيير النشر أو الأسعار أو إنشاء الطلبات.</p>
      <form action="/merchants/public-stores" method="get" style={{
        display: "flex", flexWrap: "wrap", gap: "0.75rem", marginBlock: "1rem",
        alignItems: "end",
      }}>
        <label style={{ display: "grid", gap: "0.25rem" }}>
          معرّف المدينة لدى DSH
          <input name="city" aria-label="معرّف المدينة" required maxLength={64}
            defaultValue={scope?.city ?? ""} placeholder="sanaa"
            pattern={publicIdInputPattern} style={{ minHeight: 44 }} />
        </label>
        <label style={{ display: "grid", gap: "0.25rem", flex: "1 1 12rem" }}>
          البحث باسم المتجر
          <input name="q" aria-label="البحث باسم المتجر" pattern={publicSearchInputPattern} title={publicSearchInputTitle}
            defaultValue={scope?.query ?? ""} placeholder="اسم المتجر"
            style={{ minHeight: 44, width: "100%" }} />
        </label>
        <label style={{ display: "grid", gap: "0.25rem" }}>
          نوع النشاط لدى DSH
          <input name="vertical" aria-label="رمز نوع النشاط" maxLength={64}
            list="operator-public-vertical-options" defaultValue={scope?.vertical ?? ""}
            placeholder="grocery" pattern={publicIdInputPattern} style={{ minHeight: 44 }} />
          {verticals ? <datalist id="operator-public-vertical-options">
            {verticals.items.map(item => <option key={item.id} value={item.id}
              label={`${item.id} (${item.storeCount})`} />)}
          </datalist> : null}
        </label>
        <button type="submit" style={{ minHeight: 44, paddingInline: "1rem", cursor: "pointer" }}>
          عرض المتاجر
        </button>
      </form>
      {!scope?.city && !error ? <p role="status">حدد مدينة لقراءة متاجرها من DSH.</p> : null}
      {verticalsError ? <p role="status">{verticalsError}</p> : null}
      {error ? <p role="alert">{error}</p> : null}
      {error && scope?.cursor ? <Link to={publicStorePageHref({ city: scope.city, query: scope.query, vertical: scope.vertical })}>
        العودة إلى أول صفحة
      </Link> : null}
      {page && scope ? (
        <section aria-label="نتائج المتاجر المنشورة">
          <p role="status">عدد المتاجر في هذه الصفحة: {page.items.length} — مراجعة DSH: {page.revision}</p>
          {page.items.length === 0 ? <p>لا توجد متاجر عامة مطابقة لهذا البحث.</p> : (
            <ul className={styles.sectionGrid}>
              {page.items.map(store => (
                <li key={store.id} className={styles.sectionCard}>
                  <strong>{store.name}</strong>
                  <Link to={publicStoreDetailHref(store.id, { city: scope.city, query: scope.query, vertical: scope.vertical })}>
                    عرض التفاصيل والعروض المنشورة
                  </Link>
                  <span>المدينة: {store.cityId} — القطاع: {store.verticalId}</span>
                  <span>معرّف المتجر: <code dir="ltr">{store.id}</code></span>
                  <span>{orderabilityLabels[store.orderabilityStatus]}</span>
                </li>
              ))}
            </ul>
          )}
          <nav aria-label="صفحات المتاجر" style={{ display: "flex", gap: "1rem", marginBlock: "1rem" }}>
            {scope.cursor ? <Link to={publicStorePageHref({ city: scope.city, query: scope.query, vertical: scope.vertical })}>
              العودة إلى أول صفحة
            </Link> : null}
            {page.nextCursor ? <Link to={publicStorePageHref({
              city: scope.city, query: scope.query, vertical: scope.vertical, cursor: page.nextCursor,
            })}>عرض الصفحة التالية</Link> : null}
          </nav>
        </section>
      ) : null}
    </main>
  );
}

export default function PublicStoresMonitor() { const searchParams = useRouteQuery(); const input = useMemo(() => ({ searchParams }), [searchParams]); return <OperatorOwnerView input={input} load={load} />; }
