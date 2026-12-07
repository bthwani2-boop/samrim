"use client";


import {
  type CityFulfillmentMode, type CityFulfillmentPolicy, type CityFulfillmentPolicyChange, isCityFulfillmentPolicyChange,
  type StoreRelation,
} from "@bthwani/dsh";
import type { BrowserIdentitySession } from "@bthwani/identity";
import { Alert, Button, Card, Checkbox, Input, Space, Typography } from "antd";
import { useLayoutEffect, useRef, useState } from "react";
import { dshCommandLifetime } from "../command-recovery/dsh-command-settlement";
import { fulfillmentPolicyRecovery, readFulfillmentPolicy, reconcileFulfillmentPolicy } from "./fulfillment-policy-command";

const options: ReadonlyArray<{ value: CityFulfillmentMode; label: string }> = [
  { value: "BTHWANI_CAPTAIN", label: "التوصيل بواسطة كابتن بثواني" },
  { value: "PARTNER_CAPTAIN", label: "التوصيل بواسطة كابتن المتجر" },
  { value: "CUSTOMER_PICKUP", label: "استلام العميل من المتجر" },
];

function modeLabel(mode: CityFulfillmentMode) {
  return options.find(option => option.value === mode)?.label ?? mode;
}

/** The parent keys each visit by the verified Operator, city and relation. */
export default function FulfillmentPolicyEditor({ session, city, relation, disabled, canChange }: Readonly<{
  session: BrowserIdentitySession; city: string; relation: StoreRelation; disabled: boolean; canChange: boolean;
}>) {
  const actorId = session.actorId;
  const [policy, setPolicy] = useState<CityFulfillmentPolicy | null>(null);
  const [modes, setModes] = useState<CityFulfillmentMode[]>([]);
  const [reason, setReason] = useState("");
  const [pending, setPending] = useState<CityFulfillmentPolicyChange | null>(null);
  const [recoveryReady, setRecoveryReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [failure, setFailure] = useState("");
  const active = useRef<AbortController | null>(null);
  const scope = JSON.stringify([actorId, city, relation]);

  useLayoutEffect(() => {
    setRecoveryReady(false);
    setPolicy(null);
    setPending(null);
    setModes([]);
    setReason("");
    setBusy(false);
    setMessage("");
    setFailure("");
    try {
      setPending(fulfillmentPolicyRecovery(city, relation, actorId).read(window.sessionStorage));
      setRecoveryReady(true);
    } catch {
      setFailure("تعذر قراءة سجل العملية السابقة. لن يُرسل أمر جديد.");
    }
    return () => { active.current?.abort(); active.current = null; };
  }, [actorId, city, relation]);

  function display(current: CityFulfillmentPolicy) {
    setPolicy(current);
    setModes([...current.allowedModes]);
    setReason("");
  }

  function start() {
    if (disabled || !recoveryReady || busy || active.current) return null;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setMessage("");
    setFailure("");
    setPolicy(null);
    return controller;
  }

  const isCurrent = (controller: AbortController) =>
    active.current === controller && !controller.signal.aborted;

  function finish(controller: AbortController) {
    if (isCurrent(controller)) {
      active.current = null;
      setBusy(false);
    }
  }

  async function read() {
    if (pending) return;
    const controller = start();
    if (!controller) return;
    try {
      const current = await readFulfillmentPolicy(city, relation, session, controller.signal);
      if (!isCurrent(controller)) return;
      display(current);
      setMessage("تم التحقق من السياسة الحالية لدى DSH.");
    } catch {
      if (isCurrent(controller)) setFailure("تعذر تأكيد سياسة هذه المدينة ونوع المتجر. أعد القراءة.");
    } finally {
      finish(controller);
    }
  }

  const draft = policy ? { operationId: "draft-policy", expectedVersion: policy.version, allowedModes: modes, reason } : null;
  const changed = policy !== null &&
    (policy.version === 0 || policy.allowedModes.length !== modes.length || policy.allowedModes.some(mode => !modes.includes(mode)));
  const canEdit = canChange && recoveryReady && !disabled && !busy && !pending && policy !== null;
  const canSave = canEdit && changed && isCityFulfillmentPolicyChange(draft);

  async function save() {
    if (!canChange || disabled || !recoveryReady || busy || active.current || (!pending && !canSave)) return;
    const recovering = pending !== null;
    const command = pending ?? (draft ? { ...draft, operationId: crypto.randomUUID() } : null);
    if (!command || !isCityFulfillmentPolicyChange(command)) return;
    let attempt: CityFulfillmentPolicyChange;
    try {
      attempt = fulfillmentPolicyRecovery(city, relation, actorId).retain(window.sessionStorage, command);
    } catch {
      setFailure("تعذر حفظ هوية العملية. لم يُرسل أمر جديد.");
      return;
    }
    const controller = start();
    if (!controller) return;
    setPending(attempt);
    try {
      const lifetime = dshCommandLifetime("store-policy", session, controller.signal);
      const result = await reconcileFulfillmentPolicy(city, relation, session, attempt, lifetime);
      if (!isCurrent(controller)) return;
      lifetime.requireCurrent();
      if (result.status === "confirmed") {
        fulfillmentPolicyRecovery(city, relation, actorId).clear(window.sessionStorage, attempt);
        setPending(null);
        display(result.policy);
        setMessage(result.superseded
          ? "تم تأكيد العملية؛ يعرض النموذج إصدارًا أحدث من DSH."
          : "تم حفظ السياسة والتحقق من الإصدار الحالي لدى DSH.");
      } else if (!recovering && result.status !== "unknown") {
        fulfillmentPolicyRecovery(city, relation, actorId).clear(window.sessionStorage, attempt);
        setPending(null);
        setFailure(result.status === "denied" ? "لم تُثبت صلاحية التعديل." :
          "رفض DSH العملية أو تغير الإصدار. اقرأ السياسة الحالية مجددًا.");
      } else {
        setFailure(result.status === "denied" ? "لم تُثبت الصلاحية لاسترداد العملية؛ احتفظ بمعرّفها." :
          "النتيجة غير مؤكدة. أعد إرسال العملية نفسها دون تعديل.");
      }
    } catch {
      if (isCurrent(controller)) setFailure("تعذرت المصالحة. احتفظ بالعملية الأصلية.");
    } finally {
      finish(controller);
    }
  }

  return <Card size="small" title={relation === "DIRECT" ? "المتاجر المباشرة" : "متاجر السوق"} data-scope={scope}>
    <Space direction="vertical" style={{ width: "100%" }}>
      {!canChange && <Alert type="info" title="عرض فقط؛ يتطلب التعديل صلاحية العمليات والسياسات." />}
      {!pending && <Button disabled={disabled || busy || !recoveryReady} loading={busy} onClick={() => void read()}>
        قراءة طرق التنفيذ الحالية
      </Button>}
      {policy && !pending && <>
        <Typography.Paragraph>الإصدار الحالي: {policy.version}</Typography.Paragraph>
        {policy.version === 0 ? <Alert type="info" title="لا توجد سياسة مهيأة؛ لا توجد طرق مسموحة حاليًا." /> :
          <>
            <Typography.Paragraph>آخر تعديل: {policy.changedByActor} — {policy.updatedAt}</Typography.Paragraph>
            <Typography.Paragraph>السبب: {policy.reason}</Typography.Paragraph>
          </>}
        <Typography.Text strong>طرق التنفيذ المسموح بها في المدينة</Typography.Text>
        <Checkbox.Group options={[...options]} value={modes} disabled={!canEdit}
          onChange={value => setModes(value)} />
        {modes.length === 0 && <Alert type="warning" title="الحفظ بقائمة فارغة يعني عدم السماح بأي طريقة لهذه العلاقة." />}
        <Input.TextArea aria-label="سبب تعديل طرق التنفيذ" value={reason} rows={2}
          disabled={!canEdit} onChange={event => setReason(event.target.value)} />
        <Button type="primary" disabled={!canSave} onClick={() => void save()}>اعتماد طرق التنفيذ لدى DSH</Button>
      </>}
      {pending && <>
        <Alert type="warning" title="عملية سابقة بانتظار التحقق من المالك" description={pending.operationId} />
        <Typography.Paragraph>الإصدار السابق: {pending.expectedVersion}</Typography.Paragraph>
        <Typography.Paragraph>الطرق: {pending.allowedModes.length ? pending.allowedModes.map(modeLabel).join("، ") : "لا توجد طرق مسموحة"}</Typography.Paragraph>
        <Typography.Paragraph>السبب: {pending.reason}</Typography.Paragraph>
        <Button disabled={!canChange || disabled || busy || !recoveryReady} loading={busy} onClick={() => void save()}>إعادة نفس العملية والتحقق</Button>
      </>}
      {message && <Alert type="success" role="status" title={message} />}
      {failure && <Alert type="error" role="alert" title={failure} />}
    </Space>
  </Card>;
}
