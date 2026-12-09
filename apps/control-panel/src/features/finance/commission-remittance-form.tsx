import { type BrowserIdentitySession, identityDevelopmentBrowserOrigin } from "@bthwani/identity";
import { type CommissionRemittanceKind, createBrowserFinanceCommissionReceivables, WltReadError, wltDevelopmentBrowserOrigin } from "@bthwani/wlt";
import { type FormEvent, useRef, useState } from "react";

type Props = Readonly<{
  storeId: string;
  outstandingYer: string;
  session: BrowserIdentitySession;
}>;

export default function CommissionRemittanceForm({ storeId, outstandingYer, session }: Props) {
  const [clearanceKind, setClearanceKind] = useState<CommissionRemittanceKind>("VERIFIED_REMITTANCE");
  const [amountYer, setAmountYer] = useState("");
  const [evidenceReference, setEvidenceReference] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const operationIdRef = useRef<string | null>(null);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setFeedback(null);
    const operationId = operationIdRef.current ?? `remit-${crypto.randomUUID()}`;
    operationIdRef.current = operationId;
    try {
      const client = createBrowserFinanceCommissionReceivables(identityDevelopmentBrowserOrigin, wltDevelopmentBrowserOrigin, session);
      const { value } = await client.recordRemittance(
        storeId,
        { operationId, clearanceKind, amountYer: amountYer.trim(), evidenceReference, reason },
        AbortSignal.timeout(10000),
      );
      operationIdRef.current = null;
      setAmountYer("");
      setEvidenceReference("");
      setReason("");
      setFeedback({
        kind: "ok",
        text: value.state === "REPLAYED"
          ? `تم تأكيد القيد المسبق (${value.amountYer} YER — المرجع ${value.evidenceReference}).`
          : `تم تسجيل التوريد بنجاح (${value.amountYer} YER — المرجع ${value.evidenceReference}). أعد قراءة الذمم للتحقق من الرصيد المحدّث.`,
      });
    } catch (error) {
      if (error instanceof WltReadError && (error.status === 400 || error.status === 409)) {
        operationIdRef.current = null;
        setFeedback({
          kind: "error",
          text: error.status === 409
            ? "تعذّر التسجيل: المبلغ يتجاوز الرصيد القائم أو المرجع مستخدم مسبقًا."
            : "البيانات المدخلة غير صالحة. تحقق من المبلغ الصحيح والمرجع والسبب.",
        });
      } else {
        setFeedback({
          kind: "error",
          text: "نتيجة العملية غير مؤكدة أو تعذّر التحقق من المالك. أعد المحاولة بنفس القيم أو أعد قراءة الذمم أولًا.",
        });
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="record-remittance-heading" style={{ marginBlockStart: "1.5rem" }}>
      <h2 id="record-remittance-heading">تسجيل توريد أو تسوية ذمة عمولة</h2>
      <p>الرصيد القائم الحالي: {outstandingYer} YER. يتطلب التسجيل مرجع إثبات فريد ولا يسمح بتجاوز الرصيد القائم.</p>
      <form onSubmit={onSubmit} style={{ display: "grid", gap: "0.75rem", maxWidth: "32rem" }}>
        <label style={{ display: "grid", gap: "0.25rem" }}>
          نوع التسوية
          <select value={clearanceKind} onChange={(e) => setClearanceKind(e.target.value as CommissionRemittanceKind)} disabled={busy} style={{ minHeight: 44 }}>
            <option value="VERIFIED_REMITTANCE">توريد موثّق (VERIFIED_REMITTANCE)</option>
            <option value="LAWFUL_OFFSET">مقاصة قانونية (LAWFUL_OFFSET)</option>
            <option value="REVERSAL">عكس قيد (REVERSAL)</option>
          </select>
        </label>
        <label style={{ display: "grid", gap: "0.25rem" }}>
          المبلغ بالريال اليمني الصحيح (YER)
          <input name="amountYer" inputMode="numeric" pattern="^[1-9][0-9]{0,18}$" required value={amountYer} onChange={(e) => setAmountYer(e.target.value)} disabled={busy} style={{ minHeight: 44 }} />
        </label>
        <label style={{ display: "grid", gap: "0.25rem" }}>
          مرجع الإثبات الفريد (4–128 حرفًا)
          <input name="evidenceReference" required minLength={4} maxLength={128} value={evidenceReference} onChange={(e) => setEvidenceReference(e.target.value)} disabled={busy} style={{ minHeight: 44 }} />
        </label>
        <label style={{ display: "grid", gap: "0.25rem" }}>
          السبب الموثّق
          <input name="reason" required minLength={1} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} disabled={busy} style={{ minHeight: 44 }} />
        </label>
        <button type="submit" disabled={busy} style={{ minHeight: 44, paddingInline: "1rem", cursor: "pointer" }}>
          {busy ? "جاري التسجيل…" : "تسجيل التوريد"}
        </button>
      </form>
      {feedback ? <p role={feedback.kind === "error" ? "alert" : "status"}>{feedback.text}</p> : null}
    </section>
  );
}
