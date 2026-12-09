import { DshPublicError, dshDevelopmentBrowserOrigin, isPublicId, type OperatorStoreFinancialStanding, publicIdInputPattern, readBrowserOperatorStoreFinancialStanding } from "@bthwani/dsh";
import { captureJsonRecord } from "@bthwani/http-json";
import type { BrowserOperatorWorkspaceAccess } from "@bthwani/identity";
import { identityDevelopmentBrowserOrigin } from "@bthwani/identity";
import { createBrowserFinanceCommissionReceivables, type StoreCommissionReceivablesSummary, WltReadError, wltDevelopmentBrowserOrigin } from "@bthwani/wlt";
import styles from "../operator-shell/operator-shell.module.css";
import WorkspaceUnavailable from "../operator-shell/workspace-unavailable";
import { OperatorOwnerView } from "../session/operator-owner-view";
import CommissionRemittanceForm from "./commission-remittance-form";

const relations = { DIRECT: "مباشر", MARKETPLACE: "السوق" } as const;
const standingMessages = {
  absent: "لم يُعثر على متجر حالي بهذا المعرّف لدى DSH.",
  unavailable: "تعذّر التحقق من وضع المتجر الحالي لدى DSH.",
  denied: "رُفضت القراءة الحالية؛ لا تُعرض بيانات المتجر أو ذمم العمولات.",
  invalid: "تعذّر إثبات مطابقة استجابة DSH للمشغّل والمتجر المطلوبين.",
} as const;
type StandingRead = { status: "ready"; relation: OperatorStoreFinancialStanding["relation"] } |
  { status: keyof typeof standingMessages };
type Query = Record<string, string | string[] | undefined>;

async function load(
  { title, query }: Readonly<{ title: string; query: Query }>,
  browserAccess: BrowserOperatorWorkspaceAccess,
  signal: AbortSignal,
) {
  if (!browserAccess.grants.includes("finance")) {
    return <WorkspaceUnavailable title={title} description="تتطلب مراجعة ذمم عمولات التجار صلاحية العمليات المالية الحالية." reason="access-unverified" />;
  }
  const admitted = captureJsonRecord(query, [], ["storeId"]);
  const raw = admitted?.storeId;
  const valid = admitted && (raw === undefined || isPublicId(raw));
  const storeId = valid && isPublicId(raw) ? raw : "";
  let summary: StoreCommissionReceivablesSummary | null = null;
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
        standing = {
          status: error instanceof DshPublicError
            ? error.status === 401 || error.status === 403 ? "denied"
              : error.status === 404 ? "absent"
                : error.status === 502 ? "invalid" : "unavailable"
            : "unavailable",
        };
      }
    }
    if (standing.status === "ready") {
      if (!wltOrigin) {
        message = "اتصال WLT المعزول غير مهيأ؛ لا يمكن قراءة ذمم العمولات.";
      } else {
        try {
          summary = (await createBrowserFinanceCommissionReceivables(identityDevelopmentBrowserOrigin, wltOrigin, browserAccess.session).read(storeId, signal)).value;
        } catch (error) {
          if (error instanceof WltReadError && (error.status === 401 || error.status === 403)) {
            standing = { status: "denied" };
          }
          message = "رفض المالك القراءة أو تعذّر التحقق من ذمم العمولات. لا تُعرض بيانات غير مؤكدة.";
        }
      }
    }
  }

  return (
    <main className={styles.workspace} aria-labelledby="receivables-heading">
      <h1 id="receivables-heading">{title}</h1>
      <p>قراءة وضع المتجر الحالي من DSH وملخص ذمم العمولات والتوريدات المحفوظ لدى WLT بالريال اليمني الصحيح.</p>
      <form action="/finance/merchant-commission-receivables" method="get" style={{ display: "flex", gap: "0.75rem", flexWrap: "wrap", alignItems: "end", marginBlock: "1rem" }}>
        <label style={{ display: "grid", gap: "0.25rem", flex: "1 1 15rem" }}>
          معرّف المتجر
          <input name="storeId" required maxLength={64} pattern={publicIdInputPattern} defaultValue={storeId} style={{ minHeight: 44, width: "100%" }} />
        </label>
        <button type="submit" style={{ minHeight: 44, paddingInline: "1rem", cursor: "pointer" }}>قراءة الذمم</button>
      </form>
      {!storeId && !message ? <p role="status">حدد معرّف متجر لمراجعة ذمم عمولاته.</p> : null}
      {message ? <p role="alert">{message}</p> : null}
      {standing ? (
        <section data-dsh-standing={standing.status} aria-labelledby="receivables-store-heading">
          <h2 id="receivables-store-heading">وضع المتجر الحالي — DSH</h2>
          {standing.status === "ready" ? <p>طريقة العمل الحالية: {relations[standing.relation]}</p> : <p>{standingMessages[standing.status]}</p>}
        </section>
      ) : null}
      {summary ? (
        <section data-owner-readback="ready" aria-labelledby="receivables-summary-heading">
          <h2 id="receivables-summary-heading">ملخص ذمم العمولات — WLT</h2>
          <dl>
            <dt>إجمالي العمولات المستحقة</dt>
            <dd>{summary.totalAccruedYer} {summary.currency}</dd>
            <dt>إجمالي التوريدات والمقاصات المؤكدة</dt>
            <dd>{summary.totalClearedYer} {summary.currency}</dd>
            <dt>الرصيد القائم غير المورّد</dt>
            <dd>{summary.outstandingYer} {summary.currency}</dd>
            <dt>عدد قيود الاستحقاق</dt>
            <dd>{summary.receivableCount}</dd>
            <dt>عدد قيود التوريد والتسوية</dt>
            <dd>{summary.remittanceCount}</dd>
          </dl>
          {summary.outstandingYer !== "0" ? (
            <CommissionRemittanceForm storeId={storeId} outstandingYer={summary.outstandingYer} session={browserAccess.session} />
          ) : null}
        </section>
      ) : null}
    </main>
  );
}

export default function CommissionReceivablesReviewPage(props: Readonly<{ title: string; query: Query }>) {
  return <OperatorOwnerView input={props} load={load} />;
}
