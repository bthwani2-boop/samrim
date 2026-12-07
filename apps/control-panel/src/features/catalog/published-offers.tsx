"use client";

import { dshDevelopmentBrowserOrigin, getPublicStore, listMarketplaceOffers, listPublicCities, listPublicOffers, listPublicVerticals, type MarketplaceOffer, type PublicOffer, type PublicPage, type PublicStore, type PublicVertical, publicIdInputPattern, publicSearchInputPattern } from "@bthwani/dsh";
import type { BrowserOperatorWorkspaceAccess } from "@bthwani/identity";
import Link from "next/link";
import { publicSearchInputTitle } from "../navigation/public-search-query";
import styles from "../operator-shell/operator-shell.module.css";
import WorkspaceUnavailable from "../operator-shell/workspace-unavailable";
import { OperatorOwnerView } from "../session/operator-owner-view";
import PublicMarketOverview from "../workspace/public-market-overview";
import { marketplaceOfferHref, parsePublicCatalogQuery, publishedOfferHref } from "./catalog-route-query";
import catalogStyles from "./published-offers.module.css";

async function load({ searchParams, pathname = "/catalog" }: Readonly<{
  searchParams: Promise<Record<string, string | string[] | undefined>>;
  pathname?: "/catalog" | "/catalog/products";
}>, browserAccess: BrowserOperatorWorkspaceAccess, signal: AbortSignal) {
  // A route-group layout alone is not a data authorization boundary during RSC rendering.
  const access = { ...browserAccess.session, grants: browserAccess.grants };
  if (!access?.grants.includes("catalog")) {
    return <WorkspaceUnavailable title="الكتالوج المركزي" description="تتطلب هذه الصفحة صلاحية الكتالوج الحالية." reason="access-unverified" />;
  }

  const products = pathname === "/catalog/products";
  const selection = parsePublicCatalogQuery(await searchParams, pathname);
  const marketplace = selection.kind === "marketplace";
  const scope = selection.kind === "offers" ? selection.scope : null;
  const marketScope = marketplace ? selection.scope : null;
  const owner = dshDevelopmentBrowserOrigin;
  let store: PublicStore | null = null;
  let offers: PublicPage<PublicOffer> | null = null;
  let marketOffers: PublicPage<MarketplaceOffer> | null = null;
  let cities: PublicPage<string> | null = null;
  let verticals: PublicPage<PublicVertical> | null = null;
  let error = "";
  let optionsError = "";
  if (selection.scope === null) {
    error = "معلمات المتجر أو البحث أو الصفحة غير صالحة. أعد البحث من البداية.";
  } else if ((scope?.storeId || marketplace) && !owner) {
    error = "اتصال DSH غير مهيأ؛ لا توجد عروض مؤكدة.";
  } else if (marketScope && owner) {
    const results = await Promise.allSettled([
      listPublicCities(owner, { limit: 50, signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) }),
      marketScope.city ? listPublicVerticals(owner, marketScope.city, { limit: 50, signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) }) : Promise.resolve(null),
      marketScope.city ? listMarketplaceOffers(owner, marketScope.city, {
        ...(marketScope.vertical ? { verticalId: marketScope.vertical } : {}),
        ...(marketScope.query ? { query: marketScope.query } : {}),
        ...(marketScope.cursor ? { cursor: marketScope.cursor } : {}),
        limit: 20, signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      }) : Promise.resolve(null),
    ] as const);
    if (results[0].status === "fulfilled") cities = results[0].value;
    if (results[1].status === "fulfilled") verticals = results[1].value;
    if (results[0].status === "rejected" || results[1].status === "rejected") {
      optionsError = "تعذّرت قراءة بعض خيارات المدينة والنشاط من DSH؛ يمكن إدخال المعرّف الصحيح مباشرة.";
    }
    if (results[2].status === "fulfilled") marketOffers = results[2].value;
    else error = "تعذّر تأكيد عروض السوق من DSH. أعد القراءة من أول صفحة.";
  } else if (scope?.storeId && owner) {
    try {
      store = await getPublicStore(owner, scope.storeId, AbortSignal.any([signal, AbortSignal.timeout(5000)]));
      offers = await listPublicOffers(owner, scope.storeId, {
        ...(scope.query ? { query: scope.query } : {}),
        ...(scope.cursor ? { cursor: scope.cursor } : {}),
        limit: 20, signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      });
    } catch {
      store = null;
      offers = null;
      error = "تعذّر تأكيد المتجر أو عروضه المنشورة من DSH. أعد القراءة أو اختر متجرًا آخر.";
    }
  }

  const rows = marketOffers
    ? marketOffers.items.map(item => ({ offer: item.offer, storeName: item.storeName, verticalId: item.verticalId }))
    : offers?.items.map(offer => ({ offer, storeName: store?.name ?? "", verticalId: store?.verticalId ?? "" }));
  const next = marketScope ? marketOffers?.nextCursor : offers?.nextCursor;
  const cursor = marketScope?.cursor ?? scope?.cursor;
  const href = (nextCursor?: string) => marketScope
    ? marketplaceOfferHref({ city: marketScope.city, query: marketScope.query, ...(marketScope.vertical ? { vertical: marketScope.vertical } : {}), ...(nextCursor ? { cursor: nextCursor } : {}) }, pathname)
    : scope ? publishedOfferHref({ storeId: scope.storeId, query: scope.query, ...(nextCursor ? { cursor: nextCursor } : {}) }, pathname) : pathname;

  return (
    <main className={styles.workspace} aria-labelledby="operator-catalog-title">
      <header className={catalogStyles.intro}>
        <span className={catalogStyles.eyebrow}>الكتالوج</span>
        <h1 id="operator-catalog-title">{products ? "المنتجات المنشورة" : "الكتالوج المركزي — العروض المنشورة"}</h1>
        <p>استعرض العروض العامة المؤكدة من DSH لمتجر محدد أو ابحث عبر السوق المنشور. لا تعرض هذه الصفحة المسودات أو المخزون الخاص،
          ولا تمنح صلاحية تعديل السعر أو النشر أو إنشاء طلب.</p>
      </header>

      {selection.kind === "stores" && <PublicMarketOverview storePicker={selection.scope} action="/catalog/products"
        canVisitStores={false} canVisitCatalog />}
      <nav aria-label="نطاق البحث" className={catalogStyles.pagination}>
        <Link prefetch={false} href={pathname} aria-current={!marketplace ? "page" : undefined}>عروض متجر محدد</Link>
        <Link prefetch={false} href={pathname + "?mode=marketplace"} aria-current={marketplace ? "page" : undefined}>البحث عبر متاجر السوق</Link>
      </nav>
      {marketplace ? <form action={pathname} method="get" className={catalogStyles.filters} aria-label="البحث عبر متاجر السوق">
        <input type="hidden" name="mode" value="marketplace" />
        <label className={catalogStyles.field}>
          المدينة
          <input name="city" required pattern={publicIdInputPattern} maxLength={64} list="market-offer-cities" defaultValue={marketScope?.city ?? ""} />
          <datalist id="market-offer-cities">{cities?.items.map(id => <option key={id} value={id} />)}</datalist>
        </label>
        <label className={catalogStyles.field}>
          نوع النشاط (اختياري)
          <input name="vertical" pattern={publicIdInputPattern} maxLength={64} list="market-offer-verticals" defaultValue={marketScope?.vertical ?? ""} />
          <datalist id="market-offer-verticals">{verticals?.items.map(item => <option key={item.id} value={item.id} />)}</datalist>
        </label>
        <label className={catalogStyles.field}>
          اسم المنتج
          <input name="q" pattern={publicSearchInputPattern} title={publicSearchInputTitle} defaultValue={marketScope?.query ?? ""} />
        </label>
        <button type="submit" className={catalogStyles.submit}>بحث العروض في السوق</button>
      </form> : <form action={pathname} method="get" className={catalogStyles.filters} aria-label="تصفية العروض المنشورة">
        <label className={catalogStyles.field}>
          معرّف المتجر المنشور
          <input name="store" aria-label="معرّف المتجر المنشور" required
            pattern={publicIdInputPattern} maxLength={64} placeholder="market-sanaa"
            defaultValue={scope?.storeId ?? ""} autoComplete="off" />
        </label>
        <label className={catalogStyles.field}>
          البحث في العروض المنشورة
          <input name="q" aria-label="البحث في العروض" pattern={publicSearchInputPattern} title={publicSearchInputTitle}
            defaultValue={scope?.query ?? ""} placeholder="اسم المنتج" />
        </label>
        <button type="submit" className={catalogStyles.submit}>عرض العروض</button>
      </form>}
      {optionsError ? <p role="status">{optionsError}</p> : null}
      {marketplace && !marketScope?.city && !error ? <p role="status">حدد مدينة للبحث في عروض متاجر السوق المنشورة.</p> : null}

      {!products && scope && !scope.storeId && !error ? (
        <div role="status" className={catalogStyles.empty}>
          <p>أدخل معرّف متجر منشور لعرض عروضه العامة، أو اختر المتجر من دليل السوق المنشور لدى DSH.</p>
          <Link prefetch={false} href="/workspace">اختيار المتجر من لمحة السوق</Link>
        </div>
      ) : null}
      {error ? <p role="alert" className={catalogStyles.error}>{error}</p> : null}
      {error && cursor ? <Link prefetch={false} href={href()}>العودة إلى أول صفحة</Link> : null}

      {rows && (marketOffers || (store && offers)) ? (
        <section className={catalogStyles.results} aria-label="العروض المنشورة لدى DSH">
          <div className={catalogStyles.resultsHeader}>
            <div>
              <h2>{marketplace ? "عروض السوق المنشورة" : store?.name}</h2>
              <p role="status">العروض المعروضة في هذه الصفحة: {rows.length} — مراجعة DSH: {marketOffers?.revision ?? offers?.revision}.</p>
              {marketplace && <p>النتائج تخص السوق المنشور فقط؛ الأسعار ليست عرضًا ملزمًا لإتمام الطلب.</p>}
            </div>
          </div>
          {rows.length === 0 ? (
            <p className={catalogStyles.empty}>لا توجد عروض منشورة مطابقة للبحث.</p>
          ) : (
            <div className={catalogStyles.tableScroll}>
              <table className={catalogStyles.table} aria-label="العروض المنشورة">
                <thead>
                  <tr>
                    <th scope="col">المنتج</th>
                    {marketplace && <><th scope="col">المتجر</th><th scope="col">نوع النشاط</th></>}
                    <th scope="col">حالة العرض</th>
                    <th scope="col">السعر المنشور</th>
                    <th scope="col">رقم العرض</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map(({ offer, storeName, verticalId }) => (
                    <tr key={offer.id}>
                      <td><strong>{offer.name}</strong></td>
                      {marketplace && <><td><Link prefetch={false} href={publishedOfferHref({ storeId: offer.storeId, query: marketScope?.query ?? "" }, pathname)}>{storeName}</Link></td><td>{verticalId}</td></>}
                      <td><span className={offer.available ? catalogStyles.available : catalogStyles.unavailable}>{offer.available ? "متاح" : "غير متاح"}</span></td>
                      <td><code dir="ltr">{String(offer.priceYer)} YER</code></td>
                      <td><code dir="ltr">{offer.id}</code></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <nav aria-label="صفحات العروض" className={catalogStyles.pagination}>
            {cursor ? <Link prefetch={false} href={href()}>العودة إلى أول صفحة</Link> : null}
            {next ? <Link prefetch={false} href={href(next)}>الصفحة التالية</Link> : null}
          </nav>
        </section>
      ) : null}
    </main>
  );
}

export default function PublishedOffers(props: Parameters<typeof load>[0]) { return <OperatorOwnerView input={props} load={load} />; }
