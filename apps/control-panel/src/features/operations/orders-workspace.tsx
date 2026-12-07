"use client";

import { createBrowserOperatorOrderPreparation, createBrowserOperatorOrderStageTarget, DshPublicError, dshDevelopmentBrowserOrigin, type OrderPreparation, type OrderStageTarget } from "@bthwani/dsh";
import type { BrowserOperatorWorkspaceAccess } from "@bthwani/identity";
import { identityDevelopmentBrowserOrigin } from "@bthwani/identity";
import Link from "next/link";
import styles from "../operator-shell/operator-shell.module.css";
import WorkspaceUnavailable from "../operator-shell/workspace-unavailable";
import { OperatorOwnerView } from "../session/operator-owner-view";
import { parseOrderSelection } from "./order-selection";

const stageLabels: Record<OrderPreparation["stage"], string> = {
  CREATED: "تم إنشاء الطلب",
  MERCHANT_ACCEPTED: "قبله التاجر",
  PREPARING: "قيد التجهيز",
  READY_FOR_DISPATCH: "جاهز للإرسال",
  READY_FOR_STORE_CAPTAIN: "جاهز لكابتن المتجر",
  READY_FOR_PICKUP: "جاهز للاستلام",
};

type Input = Readonly<{ searchParams: Promise<Record<string, string | string[] | undefined>> }>;

async function load({ searchParams }: Input, access: BrowserOperatorWorkspaceAccess, signal: AbortSignal) {
  if (!access.grants.includes("operations")) {
    return <WorkspaceUnavailable title="العمليات والطلبات" description="تتطلب قراءة الطلبات صلاحية العمليات الحالية." reason="access-unverified" />;
  }

  const selection = parseOrderSelection(await searchParams);
  const canReadStageTarget = access.grants.includes("platform_policies");
  let snapshot: OrderPreparation | undefined;
  let stageTarget: OrderStageTarget | undefined;
  let notice = "";
  if (selection.kind === "invalid") {
    notice = "أدخل معرّف المتجر ومعرّف الطلب الصحيحين.";
  } else if (selection.kind === "selected") {
    try {
      signal.throwIfAborted();
      const origin = dshDevelopmentBrowserOrigin;
      if (!origin) throw new DshPublicError(503, "OWNER_UNAVAILABLE");
      snapshot = (await createBrowserOperatorOrderPreparation(identityDevelopmentBrowserOrigin, origin, access.session)(signal, selection.storeId, selection.orderId)).value;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof DshPublicError && (error.status === 401 || error.status === 403)) {
        notice = "صلاحية قراءة الطلب غير متاحة في الجلسة الحالية.";
      } else if (error instanceof DshPublicError && error.status === 404) {
        notice = "لم يُعثر على الطلب في المتجر المحدد.";
      } else {
        notice = "تعذّرت قراءة مرحلة التجهيز من خدمة الطلبات.";
      }
    }
    if (snapshot && canReadStageTarget && dshDevelopmentBrowserOrigin) {
      try {
        const readStageTarget = createBrowserOperatorOrderStageTarget(identityDevelopmentBrowserOrigin, dshDevelopmentBrowserOrigin, access.session);
        stageTarget = (await readStageTarget(signal, snapshot.fulfillmentMode, snapshot.stage)).value;
      } catch {
        signal.throwIfAborted();
      }
    }
  }

  const storeId = selection.kind === "selected" ? selection.storeId : "";
  const orderId = selection.kind === "selected" || selection.kind === "needs-store" ? selection.orderId : "";

  return (
    <main className={styles.workspace} aria-labelledby="operations-heading">
      <h1 id="operations-heading">العمليات والطلبات</h1>
      <form action="/operations" method="get" aria-label="قراءة مرحلة تجهيز الطلب"
        style={{ display: "flex", flexWrap: "wrap", alignItems: "end", gap: "0.75rem", marginBlock: "1rem" }}>
        <label style={{ display: "grid", gap: "0.25rem" }}>
          معرّف المتجر
          <input name="storeId" dir="ltr" required maxLength={64} defaultValue={storeId} style={{ minHeight: 44 }} />
        </label>
        <label style={{ display: "grid", gap: "0.25rem" }}>
          معرّف الطلب
          <input name="orderId" dir="ltr" required maxLength={38} defaultValue={orderId} style={{ minHeight: 44 }} />
        </label>
        <button type="submit" style={{ minHeight: 44 }}>قراءة مرحلة التجهيز</button>
      </form>
      {notice ? <p role="alert">{notice}</p> : null}
      {snapshot ? <section aria-label="مرحلة التجهيز المؤكدة">
        <h2>مرحلة التجهيز المؤكدة</h2>
        <p><code dir="ltr">{snapshot.orderId}</code> — {stageLabels[snapshot.stage]}</p>
      </section> : null}
      {snapshot && canReadStageTarget ? <section aria-labelledby="stage-target-heading">
        <h2 id="stage-target-heading">سياسة وقت المرحلة الحالية</h2>
        <p>تخص هذه السياسة نوع تنفيذ الطلب والمرحلة المعروضة. مهلة الطلب نفسه تعتمد على السياسة النافذة عند بدء مرحلته.</p>
        {stageTarget ? "targetMinutes" in stageTarget ? (
          <dl>
            <dt>الوقت المستهدف</dt>
            <dd>{stageTarget.targetMinutes} دقيقة</dd>
            <dt>وقت التنبيه</dt>
            <dd>{stageTarget.warningMinutes} دقيقة</dd>
            <dt>إصدار السياسة</dt>
            <dd>{stageTarget.version}</dd>
          </dl>
        ) : <p>لا يوجد وقت مستهدف معتمد لهذه المرحلة ونوع التنفيذ.</p> :
          <p role="status">تعذّرت قراءة سياسة وقت المرحلة من خدمة الطلبات.</p>}
      </section> : null}
      <ul className={styles.sectionGrid}>
        <li>
          <Link prefetch={false} className={styles.sectionCard} href="/operations/store-availability">
            <strong>جدول وإتاحة متجر</strong>
            <span>التحقق من ساعات التشغيل والإيقاف المؤقت ووقت التجهيز عبر DSH.</span>
          </Link>
        </li>
      </ul>
      <section aria-label="قدرات غير مفعلة">
        <h2>الطلبات والتوزيع</h2>
        <p>إدارة الطلبات والإسناد والاستثناءات تتطلب ربطًا مثبتًا بعقود DSH
          والصلاحيات وحالات الطلب الحقيقية؛ لن تظهر بيانات تشغيل أو أوامر صورية.</p>
      </section>
    </main>
  );
}

export default function OrdersWorkspace(props: Input) {
  return <OperatorOwnerView input={props} load={load} />;
}
