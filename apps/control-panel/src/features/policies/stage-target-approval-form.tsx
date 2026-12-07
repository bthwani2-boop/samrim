"use client";

import { createBrowserOperatorOrderStageTargetApproval, dshDevelopmentBrowserOrigin, type OrderStageTarget, prepareOrderStageTargetApproval } from "@bthwani/dsh";
import { type BrowserIdentitySession, identityDevelopmentBrowserOrigin } from "@bthwani/identity";
import { type FormEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { dshCommandLifetime } from "../command-recovery/dsh-command-settlement";
import { createPendingCommandRecovery } from "../command-recovery/pending-command";

type Approval = ReturnType<typeof prepareOrderStageTargetApproval>;

export default function StageTargetApprovalForm({ target, session }: Readonly<{ target: OrderStageTarget; session: BrowserIdentitySession }>) {
  const recovery = useMemo(() => createPendingCommandRecovery(
    `bthwani:stage-target:${JSON.stringify([session.actorId, target.fulfillmentMode, target.stage])}`, prepareOrderStageTargetApproval,
  ), [session.actorId, target.fulfillmentMode, target.stage]);
  const [pending, setPending] = useState<Approval | null>(null);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [stale, setStale] = useState(false);
  const [notice, setNotice] = useState("");
  const request = useRef<AbortController | null>(null);

  useLayoutEffect(() => {
    try {
      setPending(recovery.read(window.sessionStorage));
      setReady(true);
    } catch {
      setNotice("تعذّر استرداد محاولة الاعتماد المحفوظة.");
    }
    return () => { request.current?.abort(); request.current = null; };
  }, [recovery]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!ready || stale || request.current || !dshDevelopmentBrowserOrigin) return;
    const fields = new FormData(event.currentTarget);
    const targetMinutes = fields.get("targetMinutes");
    const warningMinutes = fields.get("warningMinutes");
    const reason = fields.get("reason");
    let command: Approval;
    try {
      if (!pending && (typeof targetMinutes !== "string" || !/^[0-9]+$/.test(targetMinutes) ||
          typeof warningMinutes !== "string" || !/^[0-9]+$/.test(warningMinutes) || typeof reason !== "string")) {
        setNotice("أدخل مددًا صحيحة وسبب الاعتماد.");
        return;
      }
      const draft = pending ?? prepareOrderStageTargetApproval({
        operationId: crypto.randomUUID(), expectedVersion: target.version,
        targetMinutes: Number(targetMinutes), warningMinutes: Number(warningMinutes), reason: String(reason).trim(),
      });
      command = recovery.retain(window.sessionStorage, draft);
    } catch {
      setNotice("تعذّر قبول المدخلات أو حفظ المحاولة. تحقق من المدد والسبب.");
      return;
    }
    const controller = new AbortController();
    request.current = controller;
    const lifetime = dshCommandLifetime("stage-target", session, controller.signal);
    setPending(command);
    setBusy(true);
    setNotice("");
    try {
      const approve = createBrowserOperatorOrderStageTargetApproval(identityDevelopmentBrowserOrigin, dshDevelopmentBrowserOrigin, session);
      const receipt = await approve(lifetime.signal, target.fulfillmentMode, target.stage, command);
      lifetime.admit(receipt.expiresAt);
      if (request.current !== controller) return;
      recovery.clear(window.sessionStorage, command);
      setPending(null);
      setStale(true);
      setNotice(`اعتمد DSH الإصدار ${receipt.value.target.version}. أعد قراءة السياسة قبل اعتماد إصدار آخر.`);
    } catch (error) {
      if (request.current !== controller || controller.signal.aborted) return;
      const refusal = lifetime.refusal(error).status;
      if (!pending && refusal !== "unknown") {
        try { recovery.clear(window.sessionStorage, command); }
        catch { setNotice("تعذّر تسوية المحاولة. احتفظ بالأمر الأصلي."); return; }
        setPending(null);
        setStale(refusal === "conflict" || refusal === "denied");
        setNotice(refusal === "conflict" ? "تغيّر الإصدار الحالي. أعد قراءة السياسة." :
          refusal === "denied" ? "صلاحية الاعتماد غير متاحة." : "رفض DSH المدخلات.");
      } else {
        setNotice("تعذّر تأكيد الاعتماد. أعد إرسال المحاولة المحفوظة بالقيم نفسها.");
      }
    } finally {
      if (request.current === controller) {
        request.current = null;
        setBusy(false);
      }
    }
  }

  return <section aria-labelledby="approve-stage-target-heading">
    <h3 id="approve-stage-target-heading">اعتماد وقت جديد للمرحلة</h3>
    {notice && <p role="status">{notice}</p>}
    {pending && <p>المحاولة المحفوظة: {pending.targetMinutes} دقيقة، تنبيه {pending.warningMinutes} دقيقة، {pending.reason}</p>}
    <form onSubmit={submit} aria-label="اعتماد سياسة وقت المرحلة">
      <fieldset disabled={!ready || busy || stale || pending !== null} hidden={pending !== null}
        style={{ maxWidth: 480, marginBlock: "0.75rem", border: 0, padding: 0 }}>
        <label style={{ display: "grid", marginBlockEnd: "0.75rem" }}>الوقت المستهدف بالدقائق
          <input name="targetMinutes" type="number" min={1} max={1440} required style={{ minHeight: 44 }} />
        </label>
        <label style={{ display: "grid", marginBlockEnd: "0.75rem" }}>وقت التنبيه بالدقائق
          <input name="warningMinutes" type="number" min={0} max={1439} required style={{ minHeight: 44 }} />
        </label>
        <label style={{ display: "grid" }}>سبب الاعتماد
          <textarea name="reason" maxLength={300} required />
        </label>
      </fieldset>
      <button type="submit" disabled={!ready || busy || stale} style={{ minHeight: 44 }}>
        {pending ? "إعادة محاولة الاعتماد" : "اعتماد الإصدار"}
      </button>
      {stale && <button type="button" onClick={() => window.location.reload()}>إعادة قراءة السياسة</button>}
    </form>
  </section>;
}
