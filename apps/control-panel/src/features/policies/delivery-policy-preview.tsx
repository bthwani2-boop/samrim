import { type CityDeliveryPolicy, type CityDeliveryPolicyChange, type CityDeliveryPolicyPreview, type CityDeliveryPolicyState, createBrowserOperatorPolicies, dshDevelopmentBrowserOrigin, isCityDeliveryPolicyChange, isCityDeliveryPolicyPreviewInput } from "@bthwani/dsh";
import type { BrowserIdentitySession } from "@bthwani/identity";
import { identityDevelopmentBrowserOrigin } from "@bthwani/identity";
import { useLayoutEffect, useRef, useState } from "react";
import { OperatorAlert, OperatorButton } from "../../components/operator-ui";
import { dshCommandLifetime } from "../command-recovery/dsh-command-settlement.ts";
import { deliveryPolicyRecovery } from "./delivery-policy-command.ts";
import { reconcilePolicyReceipt } from "./policy-reconciliation.ts";

function parseIntOrNull(raw: string): number | null {
  if (raw.trim() === "") return null;
  const n = Number(raw);
  return Number.isInteger(n) ? n : null;
}

type Band = { draftId: string; upToMeters: number | null; ratePerKmMinor: number | null };

export default function DeliveryPolicyPreview({ policy, session, disabled, canChange, onDenied, onLockChange, onCommitted }: Readonly<{
  policy: CityDeliveryPolicyState; session: BrowserIdentitySession; disabled: boolean; canChange: boolean; onDenied: () => void;
  onLockChange: (locked: boolean) => void; onCommitted: (current: CityDeliveryPolicy) => void;
}>) {
  const actorId = session.actorId;
  const [radius, setRadius] = useState<number | null>(policy.radiusMetres ?? null);
  const [distance, setDistance] = useState<number | null>(null);
  const [bands, setBands] = useState<Band[]>(policy.distanceBands?.map((b,i) => ({...b,draftId:`band-${i}`})) ?? [{ draftId:"band-0", upToMeters: null, ratePerKmMinor: null }]);
  const [result, setResult] = useState<CityDeliveryPolicyPreview | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [stale, setStale] = useState(false);
  const [reason, setReason] = useState("");
  const [pending, setPending] = useState<CityDeliveryPolicyChange | null>(null);
  const active = useRef<AbortController | null>(null);
  const [recoveryReady,setRecoveryReady] = useState(false);
  useLayoutEffect(() => {
    setRecoveryReady(false);
    try {
      const restored = deliveryPolicyRecovery(policy.cityId, actorId).read(window.sessionStorage);
      setPending(restored);
      onLockChange(restored !== null);
      setRecoveryReady(true);
    } catch {
      setError("تعذر استرداد عملية الحفظ في جلسة المتصفح. لن تُرسل عملية جديدة قبل التحقق.");
    }
  }, [actorId,policy.cityId,onLockChange]);
  function clearPending(candidate: CityDeliveryPolicyChange) {
    deliveryPolicyRecovery(policy.cityId, actorId).clear(window.sessionStorage, candidate);
    setPending(null);
    onLockChange(false);
  }
  useLayoutEffect(() => () => { active.current?.abort(); active.current = null; }, []);
  const blocked = disabled || busy || stale || !recoveryReady || pending !== null;
  const distanceBands = bands.map(({upToMeters,ratePerKmMinor})=>({upToMeters,ratePerKmMinor}));
  const input = { expectedVersion: policy.version, radiusMetres: radius, distanceMetres: distance, distanceBands };
  const valid = isCityDeliveryPolicyPreviewInput(input);
  const draft = { operationId: "draft-policy", expectedVersion: policy.version, radiusMetres: radius, distanceBands, reason };
  const readyToSave = result !== null && isCityDeliveryPolicyChange(draft);

  function clear() {
    active.current?.abort(); active.current = null; setResult(null); setError(""); setBusy(false);
  }
  function updateBand(index: number, field: "upToMeters" | "ratePerKmMinor", value: number | null) {
    clear();
    setBands(old => old.map((band, i) => i === index ? { ...band, [field]: value } : band));
  }
  async function preview() {
    if (!valid || blocked || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    const lifetime = dshCommandLifetime("store-policy", session, controller.signal);
    const signal = lifetime.signal;
    setBusy(true); setResult(null); setError("");
    try {
      lifetime.requireCurrent();
      const { value, expiresAt } = await createBrowserOperatorPolicies(identityDevelopmentBrowserOrigin, dshDevelopmentBrowserOrigin, session).previewDelivery(policy.cityId, input, signal);
      if (controller.signal.aborted || active.current !== controller) return;
      lifetime.admit(expiresAt);
      setResult(value);
    } catch (error) {
      if (controller.signal.aborted || active.current !== controller) return;
      const refusal = lifetime.refusal(error).status;
      if (refusal === "denied") { onDenied(); return; }
      if (refusal === "conflict") { setStale(true); setError("تغير إصدار السياسة. أعد قراءة السياسة الحالية."); return; }
      setError("تعذرت معاينة التعرفة من DSH.");
    } finally {
      if (active.current === controller) { active.current = null; setBusy(false); }
    }
  }
  async function save() {
    if (!canChange || disabled || busy || active.current || stale || !recoveryReady) return;
    const proposed = pending ?? { ...draft, operationId: crypto.randomUUID() };
    if (!isCityDeliveryPolicyChange(proposed) || (!pending && !readyToSave)) return;
    let candidate: CityDeliveryPolicyChange;
    try {
      candidate = deliveryPolicyRecovery(policy.cityId, actorId).retain(window.sessionStorage, proposed);
    } catch {
      setError("تعذر حفظ معرّف العملية في جلسة المتصفح. لم يُرسل التعديل.");
      return;
    }
    const controller = new AbortController();
    active.current = controller;
    const lifetime = dshCommandLifetime("store-policy", session, controller.signal);
    const signal = lifetime.signal;
    setPending(candidate); onLockChange(true); setBusy(true); setError("");
    try {
      const owner = createBrowserOperatorPolicies(identityDevelopmentBrowserOrigin, dshDevelopmentBrowserOrigin, session);
      const outcome = await reconcilePolicyReceipt<CityDeliveryPolicy>(lifetime,
        () => owner.replaceDelivery(policy.cityId, candidate, signal),
        async () => {
          const { value, expiresAt } = await owner.delivery(policy.cityId, signal);
          return { value: value.radiusMetres === undefined ? null : value, expiresAt };
        });
      if (controller.signal.aborted || active.current !== controller) return;
      if (outcome.status === "confirmed" && lifetime.current()) {
        clearPending(candidate); onCommitted(outcome.current);
        return;
      }
      const refusal = !lifetime.current() ? "unknown" : outcome.status === "confirmed" ? "unknown" : outcome.status;
      if (!pending && refusal !== "unknown") {
        try { clearPending(candidate); } catch {
          setError("تعذر مسح العملية المرفوضة من جلسة المتصفح. أعد التحقق قبل المحاولة.");
          return;
        }
        if (refusal === "denied") { onDenied(); return; }
        setStale(refusal === "conflict"); setError("رفض DSH التعديل أو تغير الإصدار. أعد قراءة السياسة قبل المحاولة.");
        return;
      }
      if (refusal === "denied" || (outcome.status === "unknown" && outcome.readDenied)) { onLockChange(false); onDenied(); return; }
      setError("لم تتأكد نتيجة الحفظ. أعد إرسال نفس العملية دون تغيير معرّفها أو قيمها.");
    } catch {
      if (active.current === controller && !controller.signal.aborted) {
        setError("تعذر إثبات نتيجة العملية. احتفظ بالأمر الأصلي وأعد التحقق.");
      }
    } finally {
      if (active.current === controller) { active.current = null; setBusy(false); }
    }
  }
  if (pending) return <section aria-label="استرداد عملية سياسة التوصيل" className="op-stack">
    <OperatorAlert type="warning" title="عملية حفظ بانتظار التحقق من DSH" description={pending.operationId} />
    <p>الإصدار السابق: {pending.expectedVersion} — النطاق: {pending.radiusMetres} متر</p>
    {pending.distanceBands.map(band => <p key={band.upToMeters ?? "open"}>
      {band.upToMeters === null ? "المسافة المتبقية" : `حتى ${band.upToMeters} متر`}: {band.ratePerKmMinor} ريال/كم
    </p>)}
    <p>سبب التعديل: {pending.reason}</p>
    {error && <OperatorAlert type="error" title={error} />}
    {!canChange && <OperatorAlert type="info" title="استرداد الحفظ يتطلب صلاحية العمليات والسياسات." />}
    <div><OperatorButton disabled={!canChange || busy || disabled} loading={busy} onClick={() => void save()}>إعادة نفس العملية والتحقق</OperatorButton></div>
  </section>;
  return <section aria-label="معاينة سياسة رسوم التوصيل" style={{ marginBlockStart: 16 }}>
    <h4>شرائح رسوم التوصيل</h4>
    {policy.distanceBands ? <section aria-label="الشرائح الحالية">
      {policy.distanceBands.map(band => <p key={band.upToMeters ?? "open"}>
        {band.upToMeters === null ? "المسافة المتبقية" : "حتى " + band.upToMeters + " متر"}: {band.ratePerKmMinor} ريال/كم
      </p>)}
    </section> : <OperatorAlert type="info" title="لا توجد تعرفة مسافة معتمدة لهذه المدينة." />}
    <p>معاينة تغيير النطاق والشرائح — الإصدار الحالي {policy.version}. الحساب تراكمي حسب سعر كل شريحة.</p>
    <div className="op-stack">
      <label className="op-field" htmlFor="delivery-policy-radius"><span className="op-field__label">النطاق المقترح (متر)</span><input type="number" step={1} className="op-input" id="delivery-policy-radius" aria-label="النطاق المقترح" min={1} max={2147483647} value={radius ?? ""} disabled={blocked}
        onChange={event => { clear(); setRadius(parseIntOrNull(event.target.value)); }} /></label>
      {bands.map((band, i) => <div key={band.draftId} className="op-row" style={{ alignItems: "flex-end" }}>
        {i !== bands.length - 1 ? <label className="op-field" htmlFor={`delivery-bound-${band.draftId}`}><span className="op-field__label">حتى متر</span><input type="number" step={1} className="op-input" id={`delivery-bound-${band.draftId}`} aria-label={"نهاية الشريحة " + (i + 1)} min={1} max={500000}
          value={band.upToMeters ?? ""} disabled={blocked} onChange={event => updateBand(i, "upToMeters", parseIntOrNull(event.target.value))} /></label> : <span>الشريحة الأخيرة المفتوحة</span>}
        <label className="op-field" htmlFor={`delivery-rate-${band.draftId}`}><span className="op-field__label">ريال لكل كيلومتر</span><input type="number" step={1} className="op-input" id={`delivery-rate-${band.draftId}`} aria-label={"سعر الشريحة " + (i + 1)} min={1} max={100000000}
          value={band.ratePerKmMinor ?? ""} disabled={blocked} onChange={event => updateBand(i, "ratePerKmMinor", parseIntOrNull(event.target.value))} /></label>
        {i !== bands.length - 1 && <OperatorButton size="small" disabled={blocked} onClick={() => { clear(); setBands(old => old.filter((_, j) => j !== i)); }}>حذف الشريحة</OperatorButton>}
      </div>)}
      <div><OperatorButton disabled={blocked || bands.length >= 30} onClick={() => { clear(); setBands(old => [...old.slice(0, -1), {draftId: crypto.randomUUID(), upToMeters: null, ratePerKmMinor: null}, ...old.slice(-1)]); }}>إضافة شريحة</OperatorButton></div>
      <label className="op-field" htmlFor="delivery-policy-distance"><span className="op-field__label">مسافة المعاينة (متر)</span><input type="number" step={1} className="op-input" id="delivery-policy-distance" aria-label="مسافة المعاينة" min={0} max={radius ?? 2147483647}
        value={distance ?? ""} disabled={blocked} onChange={event => { clear(); setDistance(parseIntOrNull(event.target.value)); }} /></label>
      <div><OperatorButton variant="primary" disabled={blocked || !valid} loading={busy} onClick={() => void preview()}>معاينة الحساب من DSH</OperatorButton></div>
      {error && <OperatorAlert type="error" title={error} />}
      {result && <OperatorAlert type="info" title={"تقدير الرسوم: " + new Intl.NumberFormat("ar-YE").format(BigInt(result.feeYer)) + " ريال يمني"}
        description="معاينة فقط — لا تحفظ السياسة ولا تسمح بالدفع أو تحصيل الأموال." />}
      {!canChange && <OperatorAlert type="info" title="المعاينة متاحة؛ يتطلب الحفظ صلاحية العمليات والسياسات." />}
      <label className="op-field" htmlFor="delivery-policy-reason"><span className="op-field__label">سبب تغيير السياسة</span><input className="op-input" id="delivery-policy-reason" aria-label="سبب تغيير سياسة التوصيل" maxLength={300} value={reason} disabled={!canChange || blocked} onChange={event => setReason(event.target.value)} /></label>
      <div><OperatorButton disabled={!canChange || blocked || !readyToSave} loading={busy} onClick={() => void save()}>حفظ سياسة التوصيل لدى DSH</OperatorButton></div>
      <p className="op-text-secondary">الحفظ في بيئة التطوير فقط؛ لا يفعّل الدفع أو الإسناد ولا يعدّل الطلبات السابقة.</p>
    </div>
  </section>;
}
