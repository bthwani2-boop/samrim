"use client";

import { resolveAgreementRecovery } from "@bthwani/wlt";
import { Alert, Button } from "antd";
import { useRouter } from "next/navigation";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { type AgreementCommandScope, agreementFingerprintInputs, prepareAgreementCommand } from "./commercial-agreement-command-input";

const modes = [
  ["BTHWANI_CAPTAIN", "توصيل بثواني"], ["PARTNER_CAPTAIN", "توصيل المتجر"], ["CUSTOMER_PICKUP", "استلام من المتجر"],
] as const;
const field: React.CSSProperties = { display: "grid", gap: 4 };
const control: React.CSSProperties = { minHeight: 44, maxWidth: "100%" };

async function digest(input: string) {
  const value = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(value), byte => byte.toString(16).padStart(2, "0")).join("");
}

export default function CommercialAgreementCommandForm(scope: AgreementCommandScope) {
  const router = useRouter();
  const heading = useId();
  const [feeModel, setFeeModel] = useState("COMMISSION");
  const [status, setStatus] = useState<"idle" | "sending" | "invalid" | "uncertain" | "rejected" | "readback">("idle");
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (active.current || status === "readback") return;
    const form = new FormData(event.currentTarget);
    const controller = new AbortController();
    active.current = controller;
    setStatus("sending");
    try {
      let preview: ReturnType<typeof prepareAgreementCommand>;
      try { preview = prepareAgreementCommand(scope, form, "proposal-input"); }
      catch { setStatus("invalid"); return; }
      const subject = scope.kind === "decisions" ? scope.proposalOperationId : "";
      const key = "bthwani.operator.agreement.v1." + await digest(JSON.stringify([scope.actorId, scope.storeId, scope.kind, scope.version, subject]));
      const fingerprints = await Promise.all(agreementFingerprintInputs(preview).map(digest));
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(18000)]);
      const outcome = await navigator.locks.request(key, { signal }, async () => {
        signal.throwIfAborted();
        const saved = localStorage.getItem(key);
        const recovery = resolveAgreementRecovery(saved, fingerprints, () => crypto.randomUUID());
        if (!recovery) return "uncertain";
        const { operationId, record } = recovery;
        signal.throwIfAborted();
        if (record !== null) localStorage.setItem(key, record);
        const response = await fetch(`/api/finance/stores/${scope.storeId}/commercial-agreement/${scope.kind}`, {
          method: "POST", signal, credentials: "same-origin", cache: "no-store", redirect: "error",
          headers: { "Content-Type": "application/json", "X-BThwani-Operator": encodeURIComponent(scope.actorId) },
          body: JSON.stringify({ ...preview, operationId }),
        });
        signal.throwIfAborted();
        const cache = response.headers.get("Cache-Control")?.toLowerCase().split(",").map(entry => entry.trim());
        if (cache?.includes("no-store") && response.status === 204 && response.body === null) return "readback";
        await response.body?.cancel();
        return cache?.includes("no-store") && [400, 401, 403, 404, 409].includes(response.status) ? "rejected" : "uncertain";
      });
      if (controller.signal.aborted) return;
      setStatus(outcome);
      if (outcome === "readback" || outcome === "rejected") router.refresh();
    } catch {
      if (!controller.signal.aborted) setStatus("uncertain");
    } finally {
      active.current = null;
    }
  }

  const busy = status === "sending";
  const message = status === "invalid" ? "تحقّق من شروط الاتفاقية والسبب والتاريخ قبل الإرسال."
    : status === "rejected" ? "تعذّر قبول الطلب. تحقّق من الصلاحية وحالة المقترح الحالية."
      : status === "uncertain" ? "تعذّر تأكيد النتيجة. اقرأ حالة الاتفاقية مجددًا، أو أعد إرسال الطلب نفسه بالقيم نفسها."
        : status === "readback" ? "جارٍ التحقق من الحالة المحفوظة لدى WLT." : null;
  return (
    <section aria-labelledby={heading} style={{ marginBlockStart: 20 }}>
      <h2 id={heading}>{scope.kind === "proposals" ? "مقترح اتفاقية جديد" : `قرار المالية للإصدار ${scope.version}`}</h2>
      {message && <Alert type={status === "readback" ? "info" : "warning"} showIcon message={message} />}
      <form onSubmit={submit}>
        <fieldset disabled={busy || status === "readback"} style={{ display: "grid", gap: 12, maxWidth: 460, border: 0, padding: 0 }}>
          {scope.kind === "proposals" ? <>
            <label style={field}>نوع المقابل<select name="feeModel" value={feeModel} onChange={event => setFeeModel(event.target.value)} style={control}>
              <option value="COMMISSION">عمولة</option><option value="SUBSCRIPTION">اشتراك</option>
            </select></label>
            {feeModel === "COMMISSION" ? <label style={field}>العمولة (%)<input name="commission" inputMode="decimal" required maxLength={7} style={control} /></label> : <>
              <label style={field}>قيمة الاشتراك بالريال اليمني<input name="amount" inputMode="numeric" required maxLength={19} style={control} /></label>
              <label style={field}>مدة الاشتراك بالأيام<input name="days" inputMode="numeric" required maxLength={10} style={control} /></label>
            </>}
            <label style={field}>مسؤول التحصيل<select name="collector" required defaultValue="" style={control}>
              <option value="" disabled>اختر مسؤول التحصيل</option><option value="PLATFORM_MANAGED">المنصة</option><option value="STORE_MANAGED">المتجر</option>
            </select></label>
            <fieldset><legend>طرق التنفيذ</legend>{modes.map(([value, label]) => (
              <label key={value} style={{ display: "block", marginBlock: 8 }}><input type="checkbox" name="modes" value={value} /> {label}</label>
            ))}</fieldset>
            <label style={field}>موعد النفاذ المقترح (UTC)<input name="effectiveAt" type="datetime-local" required style={control} /></label>
          </> : <label style={field}>القرار<select name="decision" required defaultValue="" style={control}>
            <option value="" disabled>اختر القرار</option><option value="FINANCE_APPROVED">اعتماد المراجعة</option><option value="FINANCE_REJECTED">رفض المقترح</option>
          </select></label>}
          <label style={field}>السبب<input name="reason" required maxLength={600} style={control} /></label>
          <Button type="primary" htmlType="submit" loading={busy}>{scope.kind === "proposals" ? "إرسال المقترح" : "تسجيل القرار"}</Button>
        </fieldset>
      </form>
      {(status === "readback" || status === "uncertain" || status === "rejected") &&
        <Button type="link" onClick={() => router.refresh()}>قراءة الحالة المحفوظة</Button>}
    </section>
  );
}
