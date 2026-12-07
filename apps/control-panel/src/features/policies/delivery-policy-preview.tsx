"use client";


import { type CityDeliveryPolicy, type CityDeliveryPolicyChange, type CityDeliveryPolicyPreview, type CityDeliveryPolicyState, createBrowserOperatorPolicies, dshDevelopmentBrowserOrigin, isCityDeliveryPolicyChange, isCityDeliveryPolicyPreviewInput } from "@bthwani/dsh";
import type { BrowserIdentitySession } from "@bthwani/identity";
import { identityDevelopmentBrowserOrigin } from "@bthwani/identity";
import { Alert, Button, Input, InputNumber, Space, Typography } from "antd";
import { useLayoutEffect, useRef, useState } from "react";
import { dshCommandLifetime } from "../command-recovery/dsh-command-settlement.ts";
import { deliveryPolicyRecovery } from "./delivery-policy-command.ts";
import { reconcilePolicyReceipt } from "./policy-reconciliation.ts";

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
  if (pending) return <section aria-label="استرداد عملية سياسة التوصيل">
    <Alert type="warning" title="عملية حفظ بانتظار التحقق من DSH" description={pending.operationId} />
    <Typography.Paragraph>الإصدار السابق: {pending.expectedVersion} — النطاق: {pending.radiusMetres} متر</Typography.Paragraph>
    {pending.distanceBands.map(band => <Typography.Paragraph key={band.upToMeters ?? "open"}>
      {band.upToMeters === null ? "المسافة المتبقية" : `حتى ${band.upToMeters} متر`}: {band.ratePerKmMinor} ريال/كم
    </Typography.Paragraph>)}
    <Typography.Paragraph>سبب التعديل: {pending.reason}</Typography.Paragraph>
    {error && <Alert type="error" title={error} role="alert" />}
    {!canChange && <Alert type="info" title="استرداد الحفظ يتطلب صلاحية العمليات والسياسات." />}
    <Button disabled={!canChange || busy || disabled} loading={busy} onClick={() => void save()}>إعادة نفس العملية والتحقق</Button>
  </section>;
  return <section aria-label="معاينة سياسة رسوم التوصيل" style={{ marginBlockStart: 16 }}>
    <Typography.Title level={4}>شرائح رسوم التوصيل</Typography.Title>
    {policy.distanceBands ? <section aria-label="الشرائح الحالية">
      {policy.distanceBands.map(band => <Typography.Paragraph key={band.upToMeters ?? "open"}>
        {band.upToMeters === null ? "المسافة المتبقية" : "حتى " + band.upToMeters + " متر"}: {band.ratePerKmMinor} ريال/كم
      </Typography.Paragraph>)}
    </section> : <Alert type="info" title="لا توجد تعرفة مسافة معتمدة لهذه المدينة." />}
    <Typography.Paragraph>معاينة تغيير النطاق والشرائح — الإصدار الحالي {policy.version}. الحساب تراكمي حسب سعر كل شريحة.</Typography.Paragraph>
    <Space direction="vertical" style={{ width: "100%" }}>
      <label htmlFor="delivery-policy-radius">النطاق المقترح (متر)<InputNumber id="delivery-policy-radius" aria-label="النطاق المقترح" min={1} max={2147483647} precision={0} value={radius} disabled={blocked}
        onChange={v => { clear(); setRadius(v); }} style={{ width: "100%" }} /></label>
      {bands.map((band, i) => <Space key={band.draftId} wrap align="end">
        {i !== bands.length - 1 ? <label htmlFor={`delivery-bound-${band.draftId}`}>حتى متر<InputNumber id={`delivery-bound-${band.draftId}`} aria-label={"نهاية الشريحة " + (i + 1)} min={1} max={500000} precision={0}
          value={band.upToMeters} disabled={blocked} onChange={v => updateBand(i, "upToMeters", v)} /></label> : <Typography.Text>الشريحة الأخيرة المفتوحة</Typography.Text>}
        <label htmlFor={`delivery-rate-${band.draftId}`}>ريال لكل كيلومتر<InputNumber id={`delivery-rate-${band.draftId}`} aria-label={"سعر الشريحة " + (i + 1)} min={1} max={100000000} precision={0}
          value={band.ratePerKmMinor} disabled={blocked} onChange={v => updateBand(i, "ratePerKmMinor", v)} /></label>
        {i !== bands.length - 1 && <Button disabled={blocked} onClick={() => { clear(); setBands(old => old.filter((_, j) => j !== i)); }}>حذف الشريحة</Button>}
      </Space>)}
      <Button disabled={blocked || bands.length >= 30} onClick={() => { clear(); setBands(old => [...old.slice(0, -1), {draftId: crypto.randomUUID(), upToMeters: null, ratePerKmMinor: null}, ...old.slice(-1)]); }}>إضافة شريحة</Button>
      <label htmlFor="delivery-policy-distance">مسافة المعاينة (متر)<InputNumber id="delivery-policy-distance" aria-label="مسافة المعاينة" min={0} max={radius ?? 2147483647} precision={0}
        value={distance} disabled={blocked} onChange={v => { clear(); setDistance(v); }} style={{ width: "100%" }} /></label>
      <Button type="primary" disabled={blocked || !valid} loading={busy} onClick={() => void preview()}>معاينة الحساب من DSH</Button>
      {error && <Alert type="error" title={error} role="alert" />}
      {result && <Alert type="info" role="status" title={"تقدير الرسوم: " + new Intl.NumberFormat("ar-YE").format(BigInt(result.feeYer)) + " ريال يمني"}
        description="معاينة فقط — لا تحفظ السياسة ولا تسمح بالدفع أو تحصيل الأموال." />}
      {!canChange && <Alert type="info" title="المعاينة متاحة؛ يتطلب الحفظ صلاحية العمليات والسياسات." />}
      <label htmlFor="delivery-policy-reason">سبب تغيير السياسة<Input id="delivery-policy-reason" aria-label="سبب تغيير سياسة التوصيل" maxLength={300} value={reason} disabled={!canChange || blocked} onChange={event => setReason(event.target.value)} /></label>
      <Button disabled={!canChange || blocked || !readyToSave} loading={busy} onClick={() => void save()}>حفظ سياسة التوصيل لدى DSH</Button>
      <Typography.Paragraph type="secondary">الحفظ في بيئة التطوير فقط؛ لا يفعّل الدفع أو الإسناد ولا يعدّل الطلبات السابقة.</Typography.Paragraph>
    </Space>
  </section>;
}
