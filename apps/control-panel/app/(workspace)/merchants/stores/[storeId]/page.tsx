"use client";
import type { BrowserOperatorWorkspaceAccess } from "@bthwani/identity";
import Link from "next/link";
import styles from "../../../../../src/features/operator-shell/operator-shell.module.css";
import WorkspaceUnavailable from "../../../../../src/features/operator-shell/workspace-unavailable";
import { OperatorOwnerView } from "../../../../../src/features/session/operator-owner-view";
import { readOperatorPublicationReview } from "../../../../../src/features/stores/operator-publication-review";
import { publicationReviewHref } from "../../../../../src/features/stores/publication-review-query";
import StoreDetails from "../../../../../src/features/stores/store-details";


async function load({ params, searchParams }: Readonly<{
  params: Promise<{ storeId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}>, browserAccess: BrowserOperatorWorkspaceAccess, signal: AbortSignal) {
  const { storeId } = await params;
  const review = await readOperatorPublicationReview(await searchParams, browserAccess, signal, storeId);
  if (review.kind === "denied") return <WorkspaceUnavailable title="ملف المتجر"
    description="تتطلب القراءة صلاحية إدارة التجار الحالية." reason="access-unverified" />;

  const store = review.kind === "ready" ? review.page.items.find(item => item.id === storeId) : undefined;
  return <main className={styles.workspace}>
    <h1>ملف المتجر غير المنشور</h1>
    {store && review.kind === "ready" ? <StoreDetails store={store} scope={review.scope} /> : <>
      <p role="alert">{review.kind === "invalid" ? "اختر المتجر من قائمة المراجعة لفتح نطاق القراءة الصحيح."
        : review.kind === "ready" ? "تعذّر تأكيد هذا المتجر في صفحة المراجعة الحالية."
          : "تعذّر التحقق من بيانات المتجر لدى DSH."}</p>
      <Link prefetch={false} href={"scope" in review && review.scope.city ? publicationReviewHref(review.scope) : "/merchants/joining"}>
        العودة إلى مراجعة المتاجر
      </Link>
    </>}
  </main>;
}

export default function Page(props: Parameters<typeof load>[0]) { return <OperatorOwnerView input={props} load={load} />; }
