"use client";

import { type CatalogVerticalPage, createBrowserOperatorCatalog, DshPublicError, dshDevelopmentBrowserOrigin, isPublicId, type SharedCatalogProductPage } from "@bthwani/dsh";
import { captureJsonRecord } from "@bthwani/http-json";
import type { BrowserOperatorWorkspaceAccess } from "@bthwani/identity";
import { identityDevelopmentBrowserOrigin } from "@bthwani/identity";
import Link from "next/link";
import styles from "../../../../src/features/operator-shell/operator-shell.module.css";
import WorkspaceUnavailable from "../../../../src/features/operator-shell/workspace-unavailable";
import { OperatorOwnerView } from "../../../../src/features/session/operator-owner-view";


const route = "/catalog/shared-products";
function pageLink(vertical?: string, after?: string): string {
  const query = new URLSearchParams();
  if (vertical) query.set("vertical", vertical);
  if (after) query.set("after", after);
  return query.size ? `${route}?${query}` : route;
}

async function load({ searchParams }: Readonly<{
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}>, browserAccess: BrowserOperatorWorkspaceAccess, signal: AbortSignal) {
  const access = { ...browserAccess.session, grants: browserAccess.grants };
  if (!access?.grants.includes("catalog")) {
    return <WorkspaceUnavailable title="المنتجات المشتركة" description="تتطلب هذه الصفحة صلاحية الكتالوج الحالية." reason="access-unverified" />;
  }
  const query = captureJsonRecord(await searchParams, [], ["vertical", "after"]);
  const vertical = query?.vertical;
  const after = query?.after;
  const origin = dshDevelopmentBrowserOrigin;
  const catalog = createBrowserOperatorCatalog(identityDevelopmentBrowserOrigin, origin, browserAccess.session);
  let products: SharedCatalogProductPage | undefined;
  let verticals: CatalogVerticalPage | undefined;
  let error = "";
  if (!query || (vertical !== undefined && !isPublicId(vertical)) || (after !== undefined && !isPublicId(after))) {
    error = "معلمات المجال أو الصفحة غير صالحة.";
  } else if (!origin) {
    error = "اتصال DSH أو جلسة المشغّل غير متاحة.";
  } else {
    try {
      if (vertical) products = (await catalog.listSharedProducts(signal, vertical, after)).value;
      else verticals = (await catalog.listVerticals(signal, after)).value;
    } catch (cause) {
      error = cause instanceof DshPublicError && cause.code === "CATALOG_VERTICAL_NOT_FOUND"
        ? "المجال التجاري غير موجود لدى DSH."
        : "تعذّرت قراءة السجل المركزي من DSH.";
    }
  }
  const next = products?.nextCursor ?? verticals?.nextCursor;
  return <main className={styles.workspace} aria-labelledby="shared-products-title">
    <h1 id="shared-products-title">المنتجات المشتركة</h1>
    {error && <p role="alert">{error}</p>}
    {error && <Link prefetch={false} href={route}>العودة إلى سجل المجالات</Link>}
    {verticals && <section aria-label="المجالات التجارية">
      <h2>اختر المجال التجاري</h2>
      {verticals.items.length ? <ul>{verticals.items.map(item => <li key={item.id}>
        <Link prefetch={false} href={pageLink(item.id)}><bdi>{item.id}</bdi></Link>{!item.active && " · غير مفعّل"}
      </li>)}</ul> : <p>لا توجد مجالات في هذه الصفحة.</p>}
    </section>}
    {products && <section aria-label="سجل المنتجات المشتركة">
      <p>المجال التجاري <bdi>{products.verticalId}</bdi> · <Link prefetch={false} href={route}>اختيار مجال آخر</Link></p>
      {products.items.length ? <table>
        <thead><tr><th scope="col">المنتج</th><th scope="col">المعرّف</th><th scope="col">حالة الهوية</th></tr></thead>
        <tbody>{products.items.map(item => <tr key={item.id}>
          <td>{item.name}</td><td><bdi>{item.id}</bdi></td><td>{item.active ? "نشط" : "غير نشط"}</td>
        </tr>)}</tbody>
      </table> : <p>لا توجد منتجات مشتركة في هذه الصفحة.</p>}
    </section>}
    {(products || verticals) && (next || isPublicId(after)) && <nav aria-label="صفحات السجل">
      {isPublicId(after) && <Link prefetch={false} href={pageLink(products?.verticalId)}>الصفحة الأولى</Link>}
      {next && <Link prefetch={false} href={pageLink(products?.verticalId, next)}>الصفحة التالية</Link>}
    </nav>}
  </main>;
}

export default function Page(props: Parameters<typeof load>[0]) { return <OperatorOwnerView input={props} load={load} />; }
