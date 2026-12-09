import { identityDevelopmentBrowserOrigin } from "@bthwani/identity";
import {
  type CustomerManualWithdrawalReadback,
  createBrowserFinanceWithdrawalsAndRefunds,
  type ManualWithdrawalStage,
  type OrderRefundCompensationsReadback,
  WltReadError,
  wltDevelopmentBrowserOrigin,
} from "@bthwani/wlt";
import { type FormEvent, useCallback, useState } from "react";
import { useOperatorSession } from "../session/operator-session-context";

const wltOrigin = wltDevelopmentBrowserOrigin;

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
  const [wdStage, setWdStage] = useState<ManualWithdrawalStage>("REQUESTED");
  const [wdCustomerId, setWdCustomerId] = useState("");
  const [wdAmount, setWdAmount] = useState("");
  const [wdStmtRef, setWdStmtRef] = useState("");
  const [wdReason, setWdReason] = useState("");
  const [wdMessage, setWdMessage] = useState<string | null>(null);

  const [orderId, setOrderId] = useState(initialOrderId);
  const [compData, setCompData] = useState<OrderRefundCompensationsReadback | null>(null);
  const [compError, setCompError] = useState<string | null>(null);

  const [adjId, setAdjId] = useState("");
  const [lineId, setLineId] = useState("");
  const [compCustomerId, setCompCustomerId] = useState("");
  const [lineAmt, setLineAmt] = useState("");
  const [compAmt, setCompAmt] = useState("");
  const [compReason, setCompReason] = useState("");
  const [compMessage, setCompMessage] = useState<string | null>(null);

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
          statementReference: wdStage === "RECONCILED_COMPLETED" ? wdStmtRef.trim() : null,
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
  }, [buildOwner, wdAmount, wdCustomerId, wdOpId, wdReason, wdStage, wdStmtRef, withdrawalId]);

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

  const handleRecordCompensation = useCallback(async (e: FormEvent) => {
    e.preventDefault();
    setCompMessage(null);
    const owner = buildOwner();
    if (!owner) {
      setCompMessage("تتطلب الجلسة تحققًا صالحًا من Identity.");
      return;
    }
    try {
      const res = await owner.recordOrderCompensation(
        orderId.trim(),
        {
          adjustmentId: adjId.trim(),
          orderLineId: lineId.trim(),
          customerActorId: compCustomerId.trim(),
          originalLineAmountYer: lineAmt.trim(),
          compensatedAmountYer: compAmt.trim(),
          reason: compReason.trim(),
        },
        AbortSignal.timeout(10_000),
      );
      setCompMessage(`تم تسجيل تعويض السطر (${res.value.adjustmentId} — ${res.value.state}).`);
    } catch (err) {
      if (err instanceof WltReadError && err.status === 409) {
        setCompMessage("تعارض: تم تعويض هذا السطر مسبقًا أو يوجد تضارب في رقم التسوية.");
      } else {
        setCompMessage("تعذّر تسجيل تعويض الاسترداد لدى WLT.");
      }
    }
  }, [adjId, buildOwner, compAmt, compCustomerId, compReason, lineAmt, lineId, orderId]);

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
          <label style={{ display: "grid", gap: "0.25rem" }}>
            معرّف العملية (operationId)
            <input value={wdOpId} onChange={(e) => setWdOpId(e.target.value)} required style={{ minHeight: 44 }} />
          </label>
          <label style={{ display: "grid", gap: "0.25rem" }}>
            المرحلة
            <select value={wdStage} onChange={(e) => setWdStage(e.target.value as ManualWithdrawalStage)} style={{ minHeight: 44 }}>
              <option value="REQUESTED">REQUESTED (طلب سحب)</option>
              <option value="APPROVED_HELD">APPROVED_HELD (اعتماد وحجز)</option>
              <option value="RECONCILED_COMPLETED">RECONCILED_COMPLETED (مطابقة وإتمام)</option>
              <option value="REJECTED">REJECTED (رفض)</option>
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
          {wdStage === "RECONCILED_COMPLETED" ? (
            <label style={{ display: "grid", gap: "0.25rem" }}>
              مرجع كشف الحساب
              <input value={wdStmtRef} onChange={(e) => setWdStmtRef(e.target.value)} required style={{ minHeight: 44 }} />
            </label>
          ) : null}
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
        <p>قراءة وتسجيل تعويضات إزالة الأصناف المموّلة من المنصة بسقف قيمة السطر الأصلي لدى WLT.</p>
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

        <form onSubmit={(e) => void handleRecordCompensation(e)} style={{ display: "grid", gap: "0.75rem", maxWidth: "36rem", marginTop: "1rem" }}>
          <h3>تسجيل تعويض استرداد لسطر طلب</h3>
          <label style={{ display: "grid", gap: "0.25rem" }}>
            معرّف التسوية (adjustmentId)
            <input value={adjId} onChange={(e) => setAdjId(e.target.value)} required style={{ minHeight: 44 }} />
          </label>
          <label style={{ display: "grid", gap: "0.25rem" }}>
            معرّف سطر الطلب (orderLineId)
            <input value={lineId} onChange={(e) => setLineId(e.target.value)} required style={{ minHeight: 44 }} />
          </label>
          <label style={{ display: "grid", gap: "0.25rem" }}>
            معرّف العميل
            <input value={compCustomerId} onChange={(e) => setCompCustomerId(e.target.value)} required style={{ minHeight: 44 }} />
          </label>
          <label style={{ display: "grid", gap: "0.25rem" }}>
            قيمة السطر الأصلية (ريال يمني)
            <input value={lineAmt} onChange={(e) => setLineAmt(e.target.value)} required style={{ minHeight: 44 }} />
          </label>
          <label style={{ display: "grid", gap: "0.25rem" }}>
            مبلغ التعويض (ريال يمني)
            <input value={compAmt} onChange={(e) => setCompAmt(e.target.value)} required style={{ minHeight: 44 }} />
          </label>
          <label style={{ display: "grid", gap: "0.25rem" }}>
            السبب الموثّق
            <input value={compReason} onChange={(e) => setCompReason(e.target.value)} required style={{ minHeight: 44 }} />
          </label>
          <button type="submit" style={{ minHeight: 44 }}>تسجيل تعويض الاسترداد</button>
          {compMessage ? <p role="status">{compMessage}</p> : null}
        </form>
      </section>
    </div>
  );
}
