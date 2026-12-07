"use client";

import { type CatalogCategoryPage, type CatalogVerticalPage, createBrowserOperatorCatalog, dshDevelopmentBrowserOrigin, listPublicCities, listPublicVerticals, type PublicPage, type PublicVertical, publicIdInputPattern } from "@bthwani/dsh";
import { captureJsonRecord } from "@bthwani/http-json";
import type { BrowserOperatorWorkspaceAccess } from "@bthwani/identity";
import { identityDevelopmentBrowserOrigin } from "@bthwani/identity";
import Link from "next/link";
import { parseCatalogTaxonomyQuery, parsePublicVerticalQuery } from "../../../../src/features/catalog/catalog-route-query";
import CategoryEditor from "../../../../src/features/catalog/category-editor";
import VerticalEditor from "../../../../src/features/catalog/vertical-editor";
import styles from "../../../../src/features/operator-shell/operator-shell.module.css";
import WorkspaceUnavailable from "../../../../src/features/operator-shell/workspace-unavailable";
import { OperatorOwnerView } from "../../../../src/features/session/operator-owner-view";


function verticalPageHref(city: string, cursor?: string): string {
  const params = new URLSearchParams({ city });
  if (cursor) params.set("cursor", cursor);
  return `/catalog/categories?${params.toString()}`;
}

async function load({ searchParams }: Readonly<{
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}>, browserAccess: BrowserOperatorWorkspaceAccess, signal: AbortSignal) {
  // Layout metadata never grants access; verify Identity again before reading DSH.
  const access = { ...browserAccess.session, grants: browserAccess.grants };
  if (!access?.grants.includes("catalog")) {
    return <WorkspaceUnavailable title="الفئات" description="تحتاج هذه الصفحة صلاحية الكتالوج الحالية." reason="access-unverified" />;
  }

  const params = captureJsonRecord(await searchParams, [], ["vertical", "after", "verticalAfter", "city", "cursor"]);
  const taxonomy = parseCatalogTaxonomyQuery(params);
  if (taxonomy) {
    const owner = dshDevelopmentBrowserOrigin;
    const catalog = createBrowserOperatorCatalog(identityDevelopmentBrowserOrigin, owner, browserAccess.session);
    let page: CatalogCategoryPage | null = null;
    let directory: CatalogVerticalPage | null = null;
    let error = "";
    if (!owner) error = "اتصال DSH أو جلسة المشغّل غير متاحة.";
    else {
      try {
        if (taxonomy.vertical) {
          page = (await catalog.listCategories(signal, taxonomy.vertical, taxonomy.after)).value;
        } else {
          directory = (await catalog.listVerticals(signal, taxonomy.verticalAfter)).value;
        }
      } catch { error = "تعذرت قراءة سجل الكتالوج من DSH. أعد المحاولة."; }
    }
    return <main className={styles.workspace} aria-labelledby="catalog-taxonomy-title">
      <h1 id="catalog-taxonomy-title">التصنيفات المركزية</h1>
      <p>تصنيفات المنتجات ضمن المجال التجاري، مستقلة عن المدينة ونوع المتجر. تظهر التصنيفات النشطة وغير النشطة من DSH.</p>
      {taxonomy.vertical && <p>المجال التجاري: <bdi>{taxonomy.vertical}</bdi> — <Link prefetch={false} href="/catalog/categories">اختيار مجال آخر</Link></p>}
      {error && <p role="alert">{error}</p>}
      {directory && <section aria-label="سجل المجالات التجارية">
        <h2>اختر المجال التجاري</h2>
        <p>سجل DSH الكامل، بما فيه المجالات غير المفعّلة والتي ليس لديها متاجر منشورة. لا تمنح إدارة التصنيفات أهلية للعرض أو البيع.</p>
        <VerticalEditor key={JSON.stringify([access.actorId, taxonomy.verticalAfter])} page={directory} session={browserAccess.session} />
        <nav aria-label="صفحات المجالات التجارية">
          {taxonomy.verticalAfter && <Link prefetch={false} href="/catalog/categories">العودة إلى أول صفحة</Link>}
          {directory.nextCursor && <Link prefetch={false} href={`/catalog/categories?verticalAfter=${directory.nextCursor}`}>الصفحة التالية</Link>}
        </nav>
      </section>}
      {!directory && taxonomy.verticalAfter && <Link prefetch={false} href="/catalog/categories">العودة إلى أول صفحة</Link>}
      {taxonomy.after && <Link prefetch={false} href={`/catalog/categories?vertical=${taxonomy.vertical}`}>العودة إلى أول صفحة</Link>}
      {page && <section aria-label="تصنيفات المجال">
        {page.nextCursor && <Link prefetch={false} href={`/catalog/categories?vertical=${taxonomy.vertical}&after=${page.nextCursor}`}>الصفحة التالية</Link>}
        <CategoryEditor key={JSON.stringify([access.actorId, taxonomy.vertical, taxonomy.after])} page={page} session={browserAccess.session} />
      </section>}
    </main>;
  }
  const scope = parsePublicVerticalQuery(params);
  const owner = dshDevelopmentBrowserOrigin;
  let cities: PublicPage<string> | null = null;
  let verticals: PublicPage<PublicVertical> | null = null;
  let error = "";
  let citiesWarning = "";

  if (!scope) {
    error = "معلمات المجال التجاري أو المدينة أو الصفحة غير صالحة. أعد الاختيار.";
  } else if (!owner) {
    error = "اتصال DSH المعزول غير مهيأ. لا توجد أنواع نشاط مؤكدة.";
  } else {
    const [citiesResult, verticalsResult] = await Promise.allSettled([
      listPublicCities(owner, { limit: 50, signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) }),
      scope.city ? listPublicVerticals(owner, scope.city, {
        ...(scope.cursor ? { cursor: scope.cursor } : {}),
        limit: 20,
        signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      }) : Promise.resolve(null),
    ]);
    if (citiesResult.status === "fulfilled") cities = citiesResult.value;
    else if (scope.city) citiesWarning = "تعذّر تحميل دليل المدن، ويمكن متابعة المدينة المحددة.";
    else error = "تعذّر تحميل المدن المعتمدة من DSH. أعد المحاولة.";

    if (scope.city) {
      if (verticalsResult.status === "fulfilled") verticals = verticalsResult.value;
      else error = "تعذّر تأكيد أنواع النشاط في المدينة من DSH أو انتهت صلاحية الصفحة. أعد القراءة من البداية.";
    }
  }

  return (
    <main className={styles.workspace} aria-labelledby="catalog-categories-title">
      <h1 id="catalog-categories-title">أنواع النشاط المنشورة</h1>
      <p>عرض للقراءة فقط من DSH لأنواع النشاط التي تضم متاجر عامة منشورة داخل المدينة.
        هذه ليست تصنيفات المنتجات.</p>
      <Link prefetch={false} href="/catalog/categories">إدارة التصنيفات المركزية</Link>
      <form action="/catalog/categories" method="get" style={{
        display: "flex", alignItems: "end", flexWrap: "wrap", gap: "0.75rem", marginBlock: "1rem",
      }}>
        <label style={{ display: "grid", gap: "0.25rem" }}>
          معرف المدينة المعتمدة
          <input name="city" aria-label="معرف المدينة" required
            list="operator-catalog-city-options" pattern={publicIdInputPattern}
            maxLength={64} defaultValue={scope?.city ?? ""} placeholder="sanaa"
            style={{ minHeight: 44 }} />
          {cities ? <datalist id="operator-catalog-city-options">
            {cities.items.map(city => <option key={city} value={city} />)}
          </datalist> : null}
        </label>
        <button type="submit" style={{ minHeight: 44, paddingInline: "1rem", cursor: "pointer" }}>
          عرض أنواع النشاط
        </button>
      </form>
      {citiesWarning ? <p role="status">{citiesWarning}</p> : null}
      {error ? <p role="alert">{error}</p> : null}
      {error && scope?.city && scope.cursor ? <Link prefetch={false} href={verticalPageHref(scope.city)}>العودة إلى أول صفحة</Link> : null}
      {scope && !scope.city && !error ? <p role="status">اختر مدينة لقراءة أنواع النشاط من DSH.</p> : null}
      {verticals && scope?.city ? (
        <section aria-label="أنواع النشاط المنشورة">
          <p role="status">عدد الأنواع في الصفحة: {verticals.items.length} — مراجعة DSH: {verticals.revision}</p>
          {verticals.items.length === 0 ? <p>لا توجد أنواع نشاط منشورة في هذه المدينة.</p> : (
            <ul className={styles.sectionGrid}>
              {verticals.items.map(vertical => (
                <li key={vertical.id} className={styles.sectionCard}>
                  <strong>{vertical.id}</strong>
                  <span>متاجر منشورة في المدينة: {vertical.storeCount}</span>
                </li>
              ))}
            </ul>
          )}
          <nav aria-label="صفحات أنواع النشاط" style={{
            display: "flex", gap: "1rem", flexWrap: "wrap", marginBlock: "1rem",
          }}>
            {scope.cursor ? <Link prefetch={false} href={verticalPageHref(scope.city)}>العودة إلى أول صفحة</Link> : null}
            {verticals.nextCursor ? <Link prefetch={false} href={verticalPageHref(scope.city, verticals.nextCursor)}>
              الصفحة التالية
            </Link> : null}
          </nav>
        </section>
      ) : null}
    </main>
  );
}

export default function Page(props: Parameters<typeof load>[0]) { return <OperatorOwnerView input={props} load={load} />; }
