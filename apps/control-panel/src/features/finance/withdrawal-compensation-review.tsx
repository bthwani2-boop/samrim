import { identityDevelopmentBrowserOrigin } from "@bthwani/identity";
import {
  type CustomerManualWithdrawalReadback,
  createBrowserFinanceWithdrawalsAndRefunds,
  type OrderRefundCompensationsReadback,
  WltReadError,
  wltDevelopmentBrowserOrigin,
} from "@bthwani/wlt";
import { type FormEvent, useCallback, useState } from "react";
import { useOperatorSession } from "../session/operator-session-context";

const wltOrigin = wltDevelopmentBrowserOrigin;

type AdmittedWithdrawalStage = "REQUESTED" | "APPROVED_HELD" | "REJECTED";

export default function WithdrawalCompensationReview({
  initialWithdrawalId,
  initialOrderId,
}: Readonly<{
  initialWithdrawalId: string;
  initialOrderId: string;
}>) {
  const sessionState = useOperatorSession();
  const [withdrawalId, setWithdrawalId] = useState(initialWithdrawalId);
  const [withdrawalData, setWithdrawalData] = useState<CustomerManualWithdrawalReadback | null>(null);
  const [withdrawalError, setWithdrawalError] = useState<string | null>(null);

  const [wdOpId, setWdOpId] = useState("");
  const [wdStage, setWdStage] = useState<AdmittedWithdrawalStage>("REQUESTED");
  const [wdCustomerId, setWdCustomerId] = useState("");
  const [wdAmount, setWdAmount] = useState("");
  const [wdReason, setWdReason] = useState("");
  const [wdMessage, setWdMessage] = useState<string | null>(null);

  const [orderId, setOrderId] = useState(initialOrderId);
  const [compData, setCompData] = useState<OrderRefundCompensationsReadback | null>(null);
  const [compError, setCompError] = useState<string | null>(null);

  const buildOwner = useCallback(() => {
    if (sessionState.status !== "verified") return null;
    return createBrowserFinanceWithdrawalsAndRefunds(identityDevelopmentBrowserOrigin, wltOrigin, sessionState.access.session);
  }, [sessionState]);

  const handleReadWithdrawal = useCallback(async (e: FormEvent) => {
    e.preventDefault();
    setWithdrawalError(null);
    const owner = buildOwner();
    if (!owner) {
      setWithdrawalError("تتطلب الجلسة تحققًا صالحًا من Identity.");
      return;
    }
    try {
      const res = await owner.readWithdrawal(withdrawalId.trim(), AbortSignal.timeout(10_000));
      setWithdrawalData(res.value);
    } catch {
      setWithdrawalError("تعذّر قراءة حالة طلب السحب اليدوي من WLT.");
    }
  }, [buildOwner, withdrawalId]);

  const handleRecordWithdrawal = useCallback(async (e: FormEvent) => {
    e.preventDefault();
    setWdMessage(null);
    const owner = buildOwner();
    if (!owner) {
      setWdMessage("تتطلب الجلسة تحققًا صالحًا من Identity.");
      return;
    }
    try {
      const res = await owner.recordWithdrawalEvent(
        withdrawalId.trim(),
        {
          operationId: wdOpId.trim(),
          stage: wdStage,
          customerActorId: wdCustomerId.trim(),
          amountYer: wdAmount.trim(),
          statementReference: null,
          reason: wdReason.trim(),
        },
        AbortSignal.timeout(10_000),
      );
      setWdMessage(`تم تسجيل مرحلة السحب (${res.value.stage} — ${res.value.state}).`);
    } catch (err) {
      if (err instanceof WltReadError && err.status === 409) {
        setWdMessage("تعارض: تحقق من فصل الصلاحيات والرصيد المتاح وتسلسل المراحل.");
      } else {
        setWdMessage("تعذّر تسجيل مرحلة السحب لدى WLT.");
      }
    }
  }, [buildOwner, wdAmount, wdCustomerId, wdOpId, wdReason, wdStage, withdrawalId]);

  const handleReadCompensations = useCallback(async (e: FormEvent) => {
    e.preventDefault();
    setCompError(null);
    const owner = buildOwner();
    if (!owner) {
      setCompError("تتطلب الجلسة تحققًا صالحًا من Identity.");
      return;
    }
    try {
      const res = await owner.listOrderCompensations(orderId.trim(), AbortSignal.timeout(10_000));
      setCompData(res.value);
    } catch {
      setCompError("تعذّر قراءة تعويضات الاسترداد للطلب من WLT.");
    }
  }, [buildOwner, orderId]);

  return (
    <div style={{ display: "grid", gap: "2rem" }}>
      <section aria-labelledby="manual-withdrawal-section">
        <h2 id="manual-withdrawal-section">السحب اليدوي الاستثنائي للعملاء</h2>
        <p>فصل صارم للصلاحيات بين طالب السحب والمعتمد والمطابق مع كشف الحساب لدى WLT.</p>
        <form onSubmit={(e) => void handleReadWithdrawal(e)} style={{ display: "flex", gap: "0.75rem", flexWrap: "wrap", alignItems: "end", marginBlock: "1rem" }}>
          <label style={{ display: "grid", gap: "0.25rem", flex: "1 1 14rem" }}>
            معرّف طلب السحب
            <input value={withdrawalId} onChange={(e) => setWithdrawalId(e.target.value)} required style={{ minHeight: 44 }} />
          </label>
          <button type="submit" style={{ minHeight: 44, paddingInline: "1rem" }}>قراءة الحالة</button>
        </form>
        {withdrawalError ? <p role="alert">{withdrawalError}</p> : null}
        {withdrawalData ? (
          withdrawalData.withdrawal ? (
            <dl>
              <dt>المرحلة الحالية</dt><dd>{withdrawalData.withdrawal.currentStage}</dd>
              <dt>العميل</dt><dd>{withdrawalData.withdrawal.customerActorId}</dd>
              <dt>المبلغ</dt><dd>{withdrawalData.withdrawal.amountYer} ريال يمني</dd>
              {withdrawalData.withdrawal.statementReference ? (
                <><dt>مرجع كشف الحساب</dt><dd>{withdrawalData.withdrawal.statementReference}</dd></>
              ) : null}
            </dl>
          ) : <p>لا توجد أحداث سحب مسجّلة لهذا المعرّف.</p>
        ) : null}

        <form onSubmit={(e) => void handleRecordWithdrawal(e)} style={{ display: "grid", gap: "0.75rem", maxWidth: "36rem", marginTop: "1rem" }}>
          <h3>تسجيل مرحلة سحب جديدة</h3>
          <p>
            المراحل المتاحة حاليًا: الطلب، والاعتماد والحجز، والرفض قبل الحجز. تبقى المطابقة والإتمام وتحرير الحجز مغلقة حتى استكمال إثبات التحويل وكشف الحساب والقيد المالي لدى WLT.
          </p>
          <label style={{ display: "grid", gap: "0.25rem" }}>
            معرّف العملية (operationId)
            <input value={wdOpId} onChange={(e) => setWdOpId(e.target.value)} required style={{ minHeight: 44 }} />
          </label>
          <label style={{ display: "grid", gap: "0.25rem" }}>
            المرحلة
            <select value={wdStage} onChange={(e) => setWdStage(e.target.value as AdmittedWithdrawalStage)} style={{ minHeight: 44 }}>
              <option value="REQUESTED">REQUESTED (طلب سحب)</option>
              <option value="APPROVED_HELD">APPROVED_HELD (اعتماد وحجز)</option>
              <option value="REJECTED">REJECTED (رفض قبل الحجز)</option>
            </select>
          </label>
          <label style={{ display: "grid", gap: "0.25rem" }}>
            معرّف العميل
            <input value={wdCustomerId} onChange={(e) => setWdCustomerId(e.target.value)} required style={{ minHeight: 44 }} />
          </label>
          <label style={{ display: "grid", gap: "0.25rem" }}>
            المبلغ (ريال يمني)
            <input value={wdAmount} onChange={(e) => setWdAmount(e.target.value)} required style={{ minHeight: 44 }} />
          </label>
          <label style={{ display: "grid", gap: "0.25rem" }}>
            السبب الموثّق
            <input value={wdReason} onChange={(e) => setWdReason(e.target.value)} required style={{ minHeight: 44 }} />
          </label>
          <button type="submit" style={{ minHeight: 44 }}>تسجيل مرحلة السحب</button>
          {wdMessage ? <p role="status">{wdMessage}</p> : null}
        </form>
      </section>

      <section aria-labelledby="refund-compensation-section">
        <h2 id="refund-compensation-section">تعويض الاسترداد لسطر طلب (مرة واحدة)</h2>
        <p>قراءة تعويضات إزالة الأصناف المموّلة من المنصة لدى WLT. تسجيل تعويض جديد مغلق حاليًا حتى ربط إثبات تعديل الطلب المعتمد من DSH والتحصيل والقيد المالي المتوازن لدى WLT.</p>
        <form onSubmit={(e) => void handleReadCompensations(e)} style={{ display: "flex", gap: "0.75rem", flexWrap: "wrap", alignItems: "end", marginBlock: "1rem" }}>
          <label style={{ display: "grid", gap: "0.25rem", flex: "1 1 14rem" }}>
            معرّف الطلب
            <input value={orderId} onChange={(e) => setOrderId(e.target.value)} required style={{ minHeight: 44 }} />
          </label>
          <button type="submit" style={{ minHeight: 44, paddingInline: "1rem" }}>قراءة التعويضات</button>
        </form>
        {compError ? <p role="alert">{compError}</p> : null}
        {compData ? (
          compData.items.length === 0 ? <p>لا توجد تعويضات استرداد مسجّلة لهذا الطلب.</p> : (
            <ul>
              {compData.items.map((item) => (
                <li key={item.adjustmentId}>
                  {item.adjustmentId} — سطر {item.orderLineId} — {item.compensatedAmountYer} / {item.originalLineAmountYer} ريال يمني
                </li>
              ))}
            </ul>
          )
        ) : null}
      </section>
    </div>
  );
}
