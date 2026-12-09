import { captureJsonRecord } from "@bthwani/http-json";
import { type BrowserOperatorWorkspaceAccess, identityDevelopmentBrowserOrigin, isIdentityActorId } from "@bthwani/identity";
import {
  type BeneficiaryDestinationReadback,
  type BeneficiaryRole,
  createBrowserFinanceBeneficiaryDestination,
  wltDevelopmentBrowserOrigin,
} from "@bthwani/wlt";
import styles from "../operator-shell/operator-shell.module.css";
import WorkspaceUnavailable from "../operator-shell/workspace-unavailable";
import { OperatorOwnerView } from "../session/operator-owner-view";
import BeneficiaryDestinationForm from "./beneficiary-destination-form";

type Query = Record<string, string | string[] | undefined>;

function parseRole(value: unknown): BeneficiaryRole | null {
  return value === "merchant" || value === "captain" ? value : null;
}

async function load(
  { title, query }: Readonly<{ title: string; query: Query }>,
  browserAccess: BrowserOperatorWorkspaceAccess,
  signal: AbortSignal,
) {
  if (!browserAccess.grants.includes("finance")) {
    return <WorkspaceUnavailable title={title} description="تتطلب إدارة وجهات الاستلام صلاحية العمليات المالية الحالية." reason="access-unverified" />;
  }
  const admitted = captureJsonRecord(query, [], ["role", "actorId"]);
  const rawRole = admitted?.role;
  const rawActor = admitted?.actorId;
  const role = rawRole === undefined ? null : parseRole(rawRole);
  const actorId = typeof rawActor === "string" && isIdentityActorId(rawActor) ? rawActor : "";
  const hasQuery = rawRole !== undefined || rawActor !== undefined;
  const valid = Boolean(admitted && (!hasQuery || (role !== null && actorId !== "")));

  let readback: BeneficiaryDestinationReadback | null = null;
  let message = valid ? "" : "حدد دور المستفيد (merchant أو captain) ومعرّفًا صالحًا.";

  if (valid && role && actorId) {
    try {
      readback = (await createBrowserFinanceBeneficiaryDestination(identityDevelopmentBrowserOrigin, wltDevelopmentBrowserOrigin, browserAccess.session).read(role, actorId, signal)).value;
    } catch {
      message = "رفض المالك القراءة أو تعذّر التحقق من وجهة المستفيد. لا تُعرض بيانات غير مؤكدة.";
    }
  }

  return (
    <main className={styles.workspace} aria-labelledby="destinations-heading">
      <h1 id="destinations-heading">{title}</h1>
      <p>مراجعة وتوثيق وجهات الاستلام الخارجية المعتمدة للتجار والكباتن لدى WLT.</p>
      <form action="/finance/beneficiary-destinations" method="get" style={{ display: "flex", gap: "0.75rem", flexWrap: "wrap", alignItems: "end", marginBlock: "1rem" }}>
        <label style={{ display: "grid", gap: "0.25rem", minWidth: "10rem" }}>
          دور المستفيد
          <select name="role" defaultValue={role ?? "captain"} style={{ minHeight: 44 }}>
            <option value="captain">كابتن (captain)</option>
            <option value="merchant">تاجر (merchant)</option>
          </select>
        </label>
        <label style={{ display: "grid", gap: "0.25rem", flex: "1 1 15rem" }}>
          معرّف المستفيد (Identity Actor ID)
          <input name="actorId" required maxLength={128} defaultValue={actorId} style={{ minHeight: 44, width: "100%" }} />
        </label>
        <button type="submit" style={{ minHeight: 44, paddingInline: "1rem", cursor: "pointer" }}>قراءة الوجهة</button>
      </form>
      {!hasQuery && !message ? <p role="status">اختر دور المستفيد ومعرّفه لمراجعة أو توثيق وجهة استلامه.</p> : null}
      {message ? <p role="alert">{message}</p> : null}
      {readback ? (
        <section data-owner-readback="ready" aria-labelledby="destination-current-heading">
          <h2 id="destination-current-heading">الوجهة الحالية المسجلة — WLT</h2>
          {readback.destination ? (
            <dl>
              <dt>معرّف الوجهة</dt>
              <dd>{readback.destination.destinationId}</dd>
              <dt>المزوّد</dt>
              <dd>{readback.destination.providerId}</dd>
              <dt>نوع المعرّف</dt>
              <dd>{readback.destination.identifierType}</dd>
              <dt>معرّف الاستلام</dt>
              <dd>{readback.destination.receivingIdentifier}</dd>
              <dt>الاسم الرسمي</dt>
              <dd>{readback.destination.officialName}</dd>
              <dt>الحالة</dt>
              <dd>{readback.destination.status === "VERIFIED" ? "موثّقة" : "ملغاة"}</dd>
            </dl>
          ) : (
            <p role="status">لا توجد وجهة استلام موثّقة لهذا المستفيد حتى الآن.</p>
          )}
          <BeneficiaryDestinationForm beneficiaryRole={readback.beneficiaryRole} actorId={readback.actorId} session={browserAccess.session} />
        </section>
      ) : null}
    </main>
  );
}

export default function BeneficiaryDestinationReviewPage(props: Readonly<{ title: string; query: Query }>) {
  return <OperatorOwnerView input={props} load={load} />;
}
