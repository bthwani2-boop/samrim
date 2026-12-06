"use client";

import { DshPublicError, dshDevelopmentBrowserOrigin, isPublicId, type OperatorStoreFinancialStanding, publicIdInputPattern, readBrowserOperatorStoreFinancialStanding } from "@bthwani/dsh";
import { captureJsonRecord } from "@bthwani/http-json";
import type { BrowserOperatorWorkspaceAccess } from "@bthwani/identity";
import { identityDevelopmentBrowserOrigin } from "@bthwani/identity";
import { type CommercialAgreementReview, createBrowserFinanceAgreement, WltReadError, wltDevelopmentBrowserOrigin } from "@bthwani/wlt";
import styles from "../operator-shell/operator-shell.module.css";
import WorkspaceUnavailable from "../operator-shell/workspace-unavailable";
import { OperatorOwnerView } from "../session/operator-owner-view";
import CommercialAgreementCommandForm from "./commercial-agreement-command-form";

const states = {
  AWAITING_MERCHANT_CONSENT: "بانتظار موافقة التاجر",
  AWAITING_FINANCE_REVIEW: "بانتظار مراجعة المالية",
  DECLINED: "رفض التاجر المقترح",
  FINANCE_REJECTED: "رفض المالية",
  REVIEW_APPROVED_PENDING_ACTIVATION: "تمت المراجعة — بانتظار التفعيل",
} as const;
const modes = { BTHWANI_CAPTAIN: "توصيل بثواني", PARTNER_CAPTAIN: "توصيل المتجر", CUSTOMER_PICKUP: "استلام من المتجر" } as const;
const relations = { DIRECT: "مباشر", MARKETPLACE: "السوق" } as const;
const standingMessages = {
  absent: "لم يُعثر على متجر حالي بهذا المعرّف لدى DSH.",
  unavailable: "تعذّر التحقق من وضع المتجر الحالي لدى DSH.",
  denied: "رُفضت القراءة الحالية؛ لا تُعرض بيانات المتجر أو المقترح.",
  invalid: "تعذّر إثبات مطابقة استجابة DSH للمشغّل والمتجر المطلوبين.",
} as const;
type StandingRead = { status: "ready"; relation: OperatorStoreFinancialStanding["relation"] } |
  { status: keyof typeof standingMessages };
type Query = Record<string, string | string[] | undefined>;

async function load({ title, query }: Readonly<{ title: string; query: Query }>, browserAccess: BrowserOperatorWorkspaceAccess, signal: AbortSignal) {
  const access = { ...browserAccess.session, grants: browserAccess.grants };
  if (!access?.grants.includes("finance")) {
    return <WorkspaceUnavailable title={title} description="تتطلب مراجعة الشروط المالية صلاحية العمليات المالية الحالية." reason="access-unverified" />;
  }
  const admitted = captureJsonRecord(query, [], ["storeId"]);
  const raw = admitted?.storeId;
  const valid = admitted && (raw === undefined || isPublicId(raw));
  const storeId = valid && isPublicId(raw) ? raw : "";
  let result: CommercialAgreementReview | null = null;
  let standing: StandingRead | null = null;
  let message = valid ? "" : "معرّف المتجر أو معاملات البحث غير صالحة.";
  if (storeId) {
    const dshOrigin = dshDevelopmentBrowserOrigin;
    const wltOrigin = wltDevelopmentBrowserOrigin;
    if (!dshOrigin) {
      standing = { status: "unavailable" };
    } else {
      try {
        const read = (await readBrowserOperatorStoreFinancialStanding(identityDevelopmentBrowserOrigin, dshOrigin, browserAccess.session, storeId, signal)).value;
        standing = { status: "ready", relation: read.relation };
      } catch (error) {
        standing = { status: error instanceof DshPublicError
          ? error.status === 401 || error.status === 403 ? "denied"
            : error.status === 404 ? "absent"
              : error.status === 502 ? "invalid" : "unavailable"
          : "unavailable" };
      }
    }
    if (standing.status === "ready") {
      if (!wltOrigin) {
        message = "اتصال WLT المعزول غير مهيأ؛ لا يمكن إثبات حالة الاتفاقية.";
      } else {
        try {
          result = (await createBrowserFinanceAgreement(identityDevelopmentBrowserOrigin, wltOrigin, browserAccess.session).review(storeId, signal)).value;
        } catch (error) {
          if (error instanceof WltReadError && (error.status === 401 || error.status === 403)) {
            standing = { status: "denied" };
          }
          message = "رفض المالك القراءة أو تعذر التحقق من الاتفاقية. لا تُعرض بيانات غير مؤكدة.";
        }
      }
    }
  }
  const proposal = result?.proposal;
  return (
    <main className={styles.workspace} aria-labelledby="agreement-heading">
      <h1 id="agreement-heading">{title}</h1>
      <p>قراءة وضع المتجر الحالي من DSH وأحدث مقترح مسجل من WLT. المراجعة لا تعني تفعيل اتفاقية أو استحقاق مبلغ أو السماح بالتحصيل.</p>
      <form action="/finance/merchant-store-commissions" method="get" style={{ display: "flex", gap: "0.75rem", flexWrap: "wrap", alignItems: "end", marginBlock: "1rem" }}>
        <label style={{ display: "grid", gap: "0.25rem", flex: "1 1 15rem" }}>
          معرّف المتجر
          <input name="storeId" required maxLength={64} pattern={publicIdInputPattern} defaultValue={storeId} style={{ minHeight: 44, width: "100%" }} />
        </label>
        <button type="submit" style={{ minHeight: 44, paddingInline: "1rem", cursor: "pointer" }}>قراءة الاتفاقية</button>
      </form>
      {!storeId && !message ? <p role="status">حدد معرّف متجر لمراجعة مقترحه المالي.</p> : null}
      {message ? <p role="alert">{message}</p> : null}
      {standing && <section data-dsh-standing={standing.status} aria-labelledby="current-store-heading">
        <h2 id="current-store-heading">وضع المتجر الحالي — DSH</h2>
        {standing.status === "ready" ? <p>طريقة العمل الحالية: {relations[standing.relation]}</p>
          : <p role={standing.status === "absent" ? "status" : "alert"}>{standingMessages[standing.status]}</p>}
        {proposal && standing.status === "ready" && standing.relation !== proposal.storeRelation &&
          <p role="alert" data-standing-mismatch="true">طريقة العمل الحالية تختلف عن المسجلة في المقترح. لا يُعد المقترح إثباتًا لأهلية المتجر الحالية.</p>}
      </section>}
      {result && !proposal ? <p role="status" data-owner-readback="absent">لا يوجد مقترح اتفاقية مسجل لهذا المعرّف لدى WLT.</p> : null}
      {proposal && <section data-owner-readback="ready" aria-labelledby="agreement-review-heading">
        <h2 id="agreement-review-heading">أحدث مقترح مسجل — الإصدار {proposal.version}</h2>
        <p role="status">{states[proposal.reviewState]}</p>
        <dl className={styles.sectionGrid}>
          <div className={styles.sectionCard}><dt>المتجر</dt><dd dir="ltr">{storeId}</dd></div>
          <div className={styles.sectionCard}><dt>علاقة المتجر في المقترح</dt><dd>{relations[proposal.storeRelation]}</dd></div>
          <div className={styles.sectionCard}><dt>المقابل المقترح</dt><dd>{proposal.feeModel === "COMMISSION" ? `${proposal.commissionBasisPoints / 100}% عمولة` : `${proposal.subscriptionAmountYer} ريال يمني لكل ${proposal.subscriptionPeriodDays} يومًا`}</dd></div>
          <div className={styles.sectionCard}><dt>مسؤولية التحصيل المقترحة</dt><dd>{proposal.collector === "PLATFORM_MANAGED" ? "المنصة" : "المتجر"}</dd></div>
          <div className={styles.sectionCard}><dt>طرق التنفيذ المقترحة</dt><dd>{proposal.fulfillmentModes.map(mode => modes[mode]).join("، ")}</dd></div>
          <div className={styles.sectionCard}><dt>موعد النفاذ المقترح (UTC)</dt><dd dir="ltr">{proposal.proposedEffectiveAt}</dd></div>
        </dl>
        <p>هذه شروط مقترحة وليست اتفاقية مفعّلة؛ لا توجد عملية خصم أو إصدار فاتورة من هذه الصفحة.</p>
      </section>}
      {result && standing?.status === "ready" && (!proposal || standing.relation === proposal.storeRelation) && <>
        {proposal?.reviewState === "AWAITING_FINANCE_REVIEW" &&
          <CommercialAgreementCommandForm session={browserAccess.session} key={JSON.stringify([access.actorId, storeId, "decision", proposal.operationId])}
            actorId={access.actorId} storeId={storeId} kind="decisions" version={proposal.version} proposalOperationId={proposal.operationId} />}
        <CommercialAgreementCommandForm session={browserAccess.session} key={JSON.stringify([access.actorId, storeId, "proposal", proposal?.version ?? 0])}
          actorId={access.actorId} storeId={storeId} kind="proposals" version={proposal?.version ?? 0} />
      </>}
    </main>
  );
}

export default function CommercialAgreementReviewPage(props: Parameters<typeof load>[0]) { return <OperatorOwnerView input={props} load={load} />; }
