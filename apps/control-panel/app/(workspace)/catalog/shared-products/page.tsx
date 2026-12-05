import { type CatalogVerticalPage, DshPublicError, isPublicId, listOperatorCatalogVerticals, listOperatorSharedCatalogProducts, type SharedCatalogProductPage } from "@bthwani/dsh";
import styles from "../../../../src/features/operator-shell/operator-shell.module.css";
import WorkspaceUnavailable from "../../../../src/features/operator-shell/workspace-unavailable";
import { currentOperatorAccess, currentOperatorCredential } from "../../../../src/server/current-operator-access";
import { isolatedOperatorOrigin } from "../../../../src/server/operator-passkey-config";

export const dynamic = "force-dynamic";

const route = "/catalog/shared-products";
function pageLink(vertical?: string, after?: string): string {
  const query = new URLSearchParams();
  if (vertical) query.set("vertical", vertical);
  if (after) query.set("after", after);
  return query.size ? `${route}?${query}` : route;
}

export default async function Page({ searchParams }: Readonly<{
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}>) {
  const access = await currentOperatorAccess();
  if (!access?.grants.includes("catalog")) {
    return <WorkspaceUnavailable title="المنتجات المشتركة" description="تتطلب هذه الصفحة صلاحية الكتالوج الحالية." reason="access-unverified" />;
  }
  const { vertical, after, ...unexpected } = await searchParams;
  const origin = isolatedOperatorOrigin(process.env.OPERATOR_POLICY_DSH_ORIGIN);
  const bearer = await currentOperatorCredential();
  let products: SharedCatalogProductPage | undefined;
  let verticals: CatalogVerticalPage | undefined;
  let error = "";
  if (Object.keys(unexpected).length || (vertical !== undefined && !isPublicId(vertical)) || (after !== undefined && !isPublicId(after))) {
    error = "معلمات المجال أو الصفحة غير صالحة.";
  } else if (!origin || !bearer) {
    error = "اتصال DSH أو جلسة المشغّل غير متاحة.";
  } else {
    try {
      const signal = AbortSignal.timeout(5000);
      if (vertical) products = await listOperatorSharedCatalogProducts(origin, access.actorId, vertical, bearer, after, signal);
      else verticals = await listOperatorCatalogVerticals(origin, access.actorId, bearer, after, signal);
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
    {error && <a href={route}>العودة إلى سجل المجالات</a>}
    {verticals && <section aria-label="المجالات التجارية">
      <h2>اختر المجال التجاري</h2>
      {verticals.items.length ? <ul>{verticals.items.map(item => <li key={item.id}>
        <a href={pageLink(item.id)}><bdi>{item.id}</bdi></a>{!item.active && " · غير مفعّل"}
      </li>)}</ul> : <p>لا توجد مجالات في هذه الصفحة.</p>}
    </section>}
    {products && <section aria-label="سجل المنتجات المشتركة">
      <p>المجال التجاري <bdi>{products.verticalId}</bdi> · <a href={route}>اختيار مجال آخر</a></p>
      {products.items.length ? <table>
        <thead><tr><th scope="col">المنتج</th><th scope="col">المعرّف</th><th scope="col">حالة الهوية</th></tr></thead>
        <tbody>{products.items.map(item => <tr key={item.id}>
          <td>{item.name}</td><td><bdi>{item.id}</bdi></td><td>{item.active ? "نشط" : "غير نشط"}</td>
        </tr>)}</tbody>
      </table> : <p>لا توجد منتجات مشتركة في هذه الصفحة.</p>}
    </section>}
    {(products || verticals) && (next || after) && <nav aria-label="صفحات السجل">
      {after && <a href={pageLink(products?.verticalId)}>الصفحة الأولى</a>}
      {next && <a href={pageLink(products?.verticalId, next)}>الصفحة التالية</a>}
    </nav>}
  </main>;
}
