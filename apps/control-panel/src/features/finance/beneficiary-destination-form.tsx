import { type BrowserIdentitySession, identityDevelopmentBrowserOrigin } from "@bthwani/identity";
import {
  type BeneficiaryRole,
  createBrowserFinanceBeneficiaryDestination,
  type DestinationIdentifierType,
  type DestinationStatus,
  WltReadError,
  wltDevelopmentBrowserOrigin,
} from "@bthwani/wlt";
import { type FormEvent, useRef, useState } from "react";

type Props = Readonly<{
  beneficiaryRole: BeneficiaryRole;
  actorId: string;
  session: BrowserIdentitySession;
}>;

export default function BeneficiaryDestinationForm({ beneficiaryRole, actorId, session }: Props) {
  const [providerId, setProviderId] = useState("kuraimi");
  const [identifierType, setIdentifierType] = useState<DestinationIdentifierType>("ACCOUNT");
  const [receivingIdentifier, setReceivingIdentifier] = useState("");
  const [officialName, setOfficialName] = useState("");
  const [status, setStatus] = useState<DestinationStatus>("VERIFIED");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const operationIdRef = useRef<string | null>(null);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setFeedback(null);
    const operationId = operationIdRef.current ?? `dest-${crypto.randomUUID()}`;
    operationIdRef.current = operationId;
    try {
      const client = createBrowserFinanceBeneficiaryDestination(identityDevelopmentBrowserOrigin, wltDevelopmentBrowserOrigin, session);
      const { value } = await client.record(
        beneficiaryRole,
        actorId,
        { operationId, providerId: providerId.trim(), identifierType, receivingIdentifier, officialName, status, reason },
        AbortSignal.timeout(10000),
      );
      operationIdRef.current = null;
      setFeedback({
        kind: "ok",
        text: value.state === "REPLAYED"
          ? `تم تأكيد القيد المسبق للوجهة (${value.status}).`
          : `تم تسجيل حالة الوجهة بنجاح (${value.status}). أعد قراءة الوجهة للتحقق.`,
      });
    } catch (error) {
      if (error instanceof WltReadError && (error.status === 400 || error.status === 409)) {
        operationIdRef.current = null;
        setFeedback({
          kind: "error",
          text: error.status === 409
            ? "تعارض في معرّف العملية؛ لم يُقبل القيد."
            : "البيانات المدخلة غير صالحة. تحقق من المزوّد والمعرّف والاسم الرسمي والسبب.",
        });
      } else {
        setFeedback({
          kind: "error",
          text: "نتيجة العملية غير مؤكدة أو تعذّر التحقق من المالك. أعد المحاولة بنفس القيم أو أعد القراءة.",
        });
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="record-destination-heading" style={{ marginBlockStart: "1.5rem" }}>
      <h2 id="record-destination-heading">توثيق أو إلغاء وجهة استلام للمستفيد</h2>
      <form onSubmit={onSubmit} style={{ display: "grid", gap: "0.75rem", maxWidth: "32rem" }}>
        <label style={{ display: "grid", gap: "0.25rem" }}>
          مزوّد التحويل المعتمد
          <input name="providerId" required pattern="^[a-z0-9-]{2,64}$" value={providerId} onChange={(e) => setProviderId(e.target.value)} disabled={busy} style={{ minHeight: 44 }} />
        </label>
        <label style={{ display: "grid", gap: "0.25rem" }}>
          نوع المعرّف
          <select value={identifierType} onChange={(e) => setIdentifierType(e.target.value as DestinationIdentifierType)} disabled={busy} style={{ minHeight: 44 }}>
            <option value="ACCOUNT">حساب (ACCOUNT)</option>
            <option value="PHONE">رقم هاتف (PHONE)</option>
            <option value="WALLET_ID">معرّف محفظة (WALLET_ID)</option>
          </select>
        </label>
        <label style={{ display: "grid", gap: "0.25rem" }}>
          معرّف الاستلام (4–128 حرفًا)
          <input name="receivingIdentifier" required minLength={4} maxLength={128} value={receivingIdentifier} onChange={(e) => setReceivingIdentifier(e.target.value)} disabled={busy} style={{ minHeight: 44 }} />
        </label>
        <label style={{ display: "grid", gap: "0.25rem" }}>
          الاسم الرسمي المطابق للهوية (2–160 حرفًا)
          <input name="officialName" required minLength={2} maxLength={160} value={officialName} onChange={(e) => setOfficialName(e.target.value)} disabled={busy} style={{ minHeight: 44 }} />
        </label>
        <label style={{ display: "grid", gap: "0.25rem" }}>
          الحالة
          <select value={status} onChange={(e) => setStatus(e.target.value as DestinationStatus)} disabled={busy} style={{ minHeight: 44 }}>
            <option value="VERIFIED">موثّقة (VERIFIED)</option>
            <option value="REVOKED">ملغاة (REVOKED)</option>
          </select>
        </label>
        <label style={{ display: "grid", gap: "0.25rem" }}>
          السبب الموثّق
          <input name="reason" required minLength={1} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} disabled={busy} style={{ minHeight: 44 }} />
        </label>
        <button type="submit" disabled={busy} style={{ minHeight: 44, paddingInline: "1rem", cursor: "pointer" }}>
          {busy ? "جاري الحفظ…" : "حفظ الوجهة لدى WLT"}
        </button>
      </form>
      {feedback ? <p role={feedback.kind === "error" ? "alert" : "status"}>{feedback.text}</p> : null}
    </section>
  );
}
