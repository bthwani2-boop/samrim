"use client";

import { type CityDeliveryPolicyState, isCityDeliveryPolicyState } from "@bthwani/dsh";
import { Alert, Button, Card, Checkbox, Form, Input, InputNumber, Select, Space, Typography } from "antd";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import {
  type CityPolicy, type CityPolicyChange, clearPendingCityPolicy, type PendingCityPolicy, parseCityPolicy, readPendingCityPolicy, reconcileCityPolicy, savePendingCityPolicy,
} from "./city-policy-command";
import CityPolicyHistory from "./city-policy-history";
import DeliveryPolicyPreview from "./delivery-policy-preview";
import FulfillmentPolicyEditor from "./fulfillment-policy-editor";
import type { PolicyCityDirectory } from "./policy-city-directory";
import { requestPolicyOwner } from "./policy-owner-web.ts";
import { type RegistrationOverview, readRegistrationOverview } from "./store-registration-command";

const validCity = /^[a-z0-9-]{1,64}$/;

export default function PoliciesWorkspace({ actorId, directory }: Readonly<{
  actorId: string;
  directory: PolicyCityDirectory;
}>) {
  const [city, setCity] = useState("");
  const [policy, setPolicy] = useState<CityPolicy | null>(null);
  const [admission, setAdmission] = useState<RegistrationOverview | null>(null);
  const [delivery, setDelivery] = useState<CityDeliveryPolicyState | "unavailable" | null>(null);
  const [maxPause, setMaxPause] = useState<number | null>(null);
  const [maxPreparation, setMaxPreparation] = useState<number | null>(null);
  const [reason, setReason] = useState("");
  const [provision, setProvision] = useState(false);
  const [pending, setPending] = useState<CityPolicyChange | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const [requiresRead, setRequiresRead] = useState(false);
  const [busy, setBusy] = useState(false);
  const [deliveryLocked, setDeliveryLocked] = useState(false);
  const [message, setMessage] = useState("");
  const [errorMessage, setErrorMessage] = useState("");

  const [recoveryReady, setRecoveryReady] = useState(false);
  const active = useRef<AbortController | null>(null);

  useEffect(() => {
    try {
      const restored = readPendingCityPolicy(window.sessionStorage, actorId);
      if (restored) {
        setCity(restored.cityId);
        setPending(restored.change);
        setUncertain(true);
        setMaxPause(restored.change.maxPauseSeconds);
        setMaxPreparation(restored.change.maxPreparationMinutes);
        setReason(restored.change.reason);
        setMessage("تم استرداد أمر سابق؛ أعد إرسال نفس العملية للمصالحة.");
      }
      setRecoveryReady(true);
    } catch {
      setRecoveryReady(false);
      setErrorMessage("تعذر التحقق من أمر السياسة المحفوظ. لا يمكن إرسال أمر جديد.");
    }
    return () => { active.current?.abort(); active.current = null; };
  }, [actorId]);

  const endpoint = validCity.test(city) ? "/api/policies/cities/" + city : null;
  const readyForChange = recoveryReady && !requiresRead && endpoint && (policy !== null || provision) &&
    maxPause !== null && Number.isSafeInteger(maxPause) && maxPause >= 0 && maxPause <= 31536000 &&
    maxPreparation !== null && Number.isSafeInteger(maxPreparation) &&
    maxPreparation >= 0 && maxPreparation <= 1440 &&
    reason.trim().length >= 1 && [...reason].length <= 300;
  const draftLocked = !recoveryReady || busy || uncertain || !!pending || deliveryLocked;

  function resetCommand() {
    setMessage("");
    setErrorMessage("");
  }

  function selectCity(value: string) {
    if (draftLocked || active.current) return;
    setCity(value);
    setPolicy(null);
    setAdmission(null);
    setDelivery(null);
    setRequiresRead(false);
    setMaxPause(null);
    setMaxPreparation(null);
    setReason("");
    setProvision(false);
    resetCommand();
  }

  async function readCurrent() {
    if (!recoveryReady || !endpoint || busy || deliveryLocked || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    const isCurrent = () => active.current === controller && !controller.signal.aborted;
    setBusy(true);
    resetCommand();
    setAdmission(null);
    setDelivery(null);
    try {
      const [response, overview, radius] = await Promise.allSettled([
        requestPolicyOwner(endpoint, actorId, "GET", undefined, controller.signal),
        pending ? Promise.resolve(null) : readRegistrationOverview(city, actorId),
        pending ? Promise.resolve(null) : requestPolicyOwner(endpoint + "?delivery=1", actorId, "GET", undefined, controller.signal).then(result => {
          if (result.status === 401 || result.status === 403) return "denied" as const;
          return result.status === 200 && isCityDeliveryPolicyState(result.document, city)
            ? result.document : "unavailable" as const;
        }),
      ]);
      if (!isCurrent()) return;
      if ((response.status === "fulfilled" && (response.value.status === 401 || response.value.status === 403)) ||
          (radius.status === "fulfilled" && radius.value === "denied")) {
        setRequiresRead(true);
        throw new Error("Identity لا يثبت صلاحية إدارة السياسات الحالية.");
      }
      if (!pending) {
        if (overview.status === "fulfilled") setAdmission(overview.value);
        setDelivery(radius.status === "fulfilled" && radius.value !== "denied" ? radius.value : "unavailable");
      }
      if (response.status === "rejected") throw response.reason;
      if (response.value.status !== 200) {
        throw new Error("تعذر قراءة سياسة إتاحة المتاجر من DSH. لا توجد قيم افتراضية مفترضة؛ لا تعتبر 503 دليلًا على غياب السياسة.");
      }
      const current = parseCityPolicy(response.value.document, city);
      if (!current) throw new Error("أعاد DSH بيانات سياسة غير معتمدة.");
      setPolicy(current);
      setRequiresRead(false);
      setProvision(false);
      if (!pending) {
        setMaxPause(current.maxPauseSeconds);
        setMaxPreparation(current.maxPreparationMinutes);
      }
      setMessage("تمت قراءة السياسة الحالية.");
    } catch (error) {
      if (!isCurrent()) return;
      setPolicy(null);
      setProvision(false);
      setErrorMessage(error instanceof Error ? error.message : "تعذر قراءة السياسة.");
    } finally {
      if (isCurrent()) { active.current = null; setBusy(false); }
    }
  }

  function draftHistoricalLimits(entry: CityPolicy) {
    if (!policy || draftLocked || active.current || requiresRead ||
        entry.cityId !== city || policy.cityId !== city || entry.version >= policy.version) return;
    setMaxPause(entry.maxPauseSeconds);
    setMaxPreparation(entry.maxPreparationMinutes);
    setReason("");
    resetCommand();
    setMessage("تم نقل القيم التاريخية إلى مسودة فقط. أدخل سببًا جديدًا واعتمدها إذا أردت تغيير السياسة.");
  }

  async function apply() {
    if (!recoveryReady || !endpoint || busy || deliveryLocked || active.current) return;
    let change = pending;
    const recovering = change !== null;
    if (!change) {
      if (!readyForChange || maxPause === null || maxPreparation === null) return;
      change = {
        operationId: crypto.randomUUID(),
        expectedVersion: policy?.version ?? 0,
        maxPauseSeconds: maxPause,
        maxPreparationMinutes: maxPreparation,
        reason,
      };
    }
    let attempt: PendingCityPolicy;
    try {
      attempt = savePendingCityPolicy(window.sessionStorage, actorId, { cityId: city, change });
    } catch {
      setErrorMessage("تعذر حفظ أمر السياسة الأصلي أو التحقق منه؛ لم يُرسل الطلب.");
      return;
    }
    const controller = new AbortController();
    active.current = controller;
    const isCurrent = () => active.current === controller && !controller.signal.aborted;
    setPending(attempt.change);
    setUncertain(true);
    setBusy(true);
    resetCommand();
    try {
      const result = await reconcileCityPolicy(endpoint, city, actorId, attempt.change, controller.signal);
      if (!isCurrent()) return;
      if (result.status === "confirmed") {
        clearPendingCityPolicy(window.sessionStorage, actorId, attempt);
        setPolicy(result.current);
        setMaxPause(result.current.maxPauseSeconds);
        setMaxPreparation(result.current.maxPreparationMinutes);
        setReason("");
        setPending(null);
        setUncertain(false);
        setProvision(false);
        setRequiresRead(false);
        setMessage(result.superseded
          ? "تم تأكيد العملية. يعرض النموذج إصدارًا أحدث قرأه من DSH."
          : result.replay ? "تم تأكيد العملية السابقة دون تكرار التعديل."
            : "تم اعتماد السياسة والتحقق من الإصدار والقيم الحالية.");
        return;
      }
      if (result.status === "denied") {
        setDelivery(null);
        setAdmission(null);
        setPolicy(null);
        setProvision(false);
        setRequiresRead(true);
      }
      if (result.status === "unknown" || recovering) {
        setErrorMessage(result.status === "denied"
          ? "تعذّر التحقق من الصلاحية لاسترداد العملية. احتفظ بمعرّفها حتى استعادة الصلاحية."
          : "نتيجة التعديل غير مؤكدة. أعد إرسال الأمر بنفس المعرّف للتحقق منه.");
        return;
      }
      clearPendingCityPolicy(window.sessionStorage, actorId, attempt);
      setPending(null);
      setUncertain(false);
      if (result.status === "conflict") {
        setPolicy(null);
        setProvision(false);
        setRequiresRead(true);
        setErrorMessage("تعارض إصدار السياسة أو معرّف العملية. اقرأ السياسة الحالية قبل التعديل.");
      } else {
        setErrorMessage(result.status === "denied"
          ? "لم تؤكد Identity صلاحية تعديل السياسة."
          : "رفض DSH أمر السياسة. راجع المدخلات قبل المحاولة.");
      }
    } catch {
      if (isCurrent()) setErrorMessage("تعذرت المصالحة أو إزالة الأمر المحفوظ. لا تُنشئ أمرًا بديلًا.");
    } finally {
      if (isCurrent()) { active.current = null; setBusy(false); }
    }
  }

  return (
    <main style={{ maxWidth: 900, marginInline: "auto", paddingBlock: 24 }}>
      <Typography.Title level={1}>السياسات</Typography.Title>
      <Typography.Paragraph>
        مركز إدارة السياسات التشغيلية والتجارية. تعرض هذه الصفحة نطاقات السياسات المتاحة للتحرير
        والنطاقات التي لم تكتمل بعد؛ ولا يغيّر مجرد عرضها أي طلب أو اتفاقية مالية.
      </Typography.Paragraph>
      <section aria-label="مجالات السياسات وحالة توفرها" style={{
        display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))",
        gap: 12, marginBlockEnd: 22,
      }}>
        <Card title="الانضمام والمتاجر" extra={<Typography.Text type="success">محرّر متاح</Typography.Text>}>
          <Typography.Paragraph>
            قبول المتاجر المباشرة ومتاجر السوق مستقل لكل مدينة ونموذج، مع شروط وإصدار
            وتسجيل من غيّر السياسة. الإتاحة لا تعني النشر أو إبرام اتفاق مالي.
          </Typography.Paragraph>
          <Link href="/policies/store-registration">إدارة قبول المتاجر: المباشر والسوق</Link>
          <Typography.Paragraph style={{ marginBlockStart: 8 }}>
            <Link href="/merchants/joining">مراجعة حقائق المتاجر غير المنشورة (صلاحية إدارة التجار)</Link>
          </Typography.Paragraph>
        </Card>
        <Card title="التشغيل والأهلية" extra={<Typography.Text type="success">محرّر متاح</Typography.Text>}>
          <Typography.Paragraph>
            سياسة توقف المتاجر ووقت التحضير حسب المدينة، دون منح المتجر صلاحية نشر جديدة.
          </Typography.Paragraph>
          <Link href="#city-availability-policy">إدارة سياسة إتاحة المتاجر أدناه</Link>
        </Card>
        <Card title="الطلبات والتوصيل" extra={<Typography.Text type="warning">غير مكتمل</Typography.Text>}>
          <Typography.Paragraph>
            أزمنة مراحل الطلبات لم تُوصل بعد إلى مالك تنفيذي. رسوم التوصيل
            وطريقة الإسناد ليستا جزءًا من سياسة تسجيل المتجر.
          </Typography.Paragraph>
          <Link href="#city-fulfillment-policy">إدارة طرق الاستلام والتوصيل حسب المدينة</Link>
          <Typography.Paragraph><Link href="/policies/stage-sla">حالة توفر سياسات أزمنة مراحل الطلبات</Link></Typography.Paragraph>
        </Card>
        <Card title="المالية والاتفاقيات" extra={<Typography.Text type="warning">غير متاح للتحرير</Typography.Text>}>
          <Typography.Paragraph>
            العمولة والاشتراك والتحصيل والتسويات يملكها WLT، ولا يحددها
            اختيار DIRECT أو MARKETPLACE. لم تُوصل هنا واجهة تحرير مالية معتمدة؛
            لا يمكن إنشاء اتفاق أو تغيير مستحقات من إعداد قبول المتاجر.
          </Typography.Paragraph>
        </Card>
        <Card title="نطاق التغطية والخدمة" extra={<Typography.Text type="warning">تحرير تطويري</Typography.Text>}>
          <Typography.Paragraph>
            نطاق المدينة والتعرفة التقديرية يملكهما DSH؛ اقرأ السياسة الحالية لتعديلهما في بيئة التطوير. أهلية طرق التوصيل والدفع تبقى مستقلة.
          </Typography.Paragraph>
        </Card>
        <Card title="السريان وسجل التغييرات">
          <Typography.Paragraph>
            راجع الإصدار والمشغّل والسبب وتاريخ التحديث في شاشة السياسة نفسها.
            لا توجد في هذه الصفحة واجهة لتعديل الأثر المالي أو استرجاع تاريخ محذوف.
          </Typography.Paragraph>
        </Card>
      </section>
      <section id="city-availability-policy" aria-label="سياسة إتاحة المتاجر حسب المدينة">
      <Card title="قراءة سياسة المدينة" style={{ marginBlockEnd: 16 }}>
        <Form layout="vertical" onFinish={() => void readCurrent()}>
          <Form.Item label="المدينة">
            <Select aria-label="اختيار المدينة" showSearch optionFilterProp="label"
              value={city || null} options={[...directory.cities]}
              disabled={draftLocked || directory.cities.length === 0}
              placeholder="اختر مدينة الخدمة" onChange={value => selectCity(value ?? "")} />
          </Form.Item>
          {directory.status === "unavailable" && <Alert type="warning" showIcon
            message="تعذر تحميل المدن من الخدمة المالكة. أعد تحميل الصفحة أو اقرأ مدينة معروفة." />}
          {directory.status === "current" && directory.cities.length === 0 && <Alert type="info"
            message="لا توجد مدن خدمة نشطة حاليًا." />}
          <details style={{ marginBlockEnd: 12 }}>
            <summary>قراءة مدينة معروفة أو مراجعة سجل تاريخي</summary>
            <Input aria-label="معرّف المدينة" value={city} maxLength={64}
              disabled={draftLocked} onChange={event => selectCity(event.target.value)} />
          </details>
          <Button htmlType="submit" disabled={!recoveryReady || !endpoint || busy || deliveryLocked} loading={busy}>قراءة سياسات المدينة الحالية</Button>
        </Form>
        {delivery && (
          <section aria-label="نطاق التوصيل الحالي" style={{ marginBlockStart: 16 }}>
            <Typography.Title level={4}>نطاق التوصيل — DSH</Typography.Title>
            {delivery === "unavailable" ? <Alert type="warning" message="تعذر التحقق من نطاق التوصيل الفعلي. لا توجد قيمة افتراضية." /> : (
              <>
                {delivery.version === 0 ? <Alert type="info" message="لم تُنشأ سياسة توصيل لهذه المدينة بعد. أدخل النطاق والتعرفة صراحةً." /> : <>
                  <Typography.Paragraph>المسافة الجغرافية القصوى: <strong>{delivery.radiusMetres}</strong> متر — الإصدار {delivery.version}</Typography.Paragraph>
                  <Typography.Paragraph>آخر تحديث: {delivery.updatedAt}</Typography.Paragraph>
                </>}
                <DeliveryPolicyPreview key={actorId + ":" + city + ":" + delivery.version}
                  policy={delivery} actorId={actorId} disabled={busy || uncertain || !!pending}
                  onLockChange={setDeliveryLocked} onCommitted={current => { setDelivery(current); setMessage("تم حفظ سياسة التوصيل وقراءة الإصدار من DSH."); }}
                  onDenied={() => { setDelivery(null); setAdmission(null); setPolicy(null); setRequiresRead(true); }} />
              </>
            )}
            <Typography.Paragraph type="secondary">تعديل النطاق والتعرفة التقديرية لدى DSH في بيئة التطوير. تفعيل التسعيرة القابلة للدفع يتطلب إثبات توافق WLT.</Typography.Paragraph>
          </section>
        )}
        {admission && (
          <section aria-label="قبول المتاجر حسب النموذج" style={{ marginBlockStart: 16 }}>
            <Typography.Title level={4}>قبول المتاجر الجديدة — DSH</Typography.Title>
            {(["MARKETPLACE", "DIRECT"] as const).map(relation => {
              const entry = admission[relation];
              return <Typography.Paragraph key={relation}>
                <strong>{relation === "MARKETPLACE" ? "متاجر السوق" : "المتاجر المباشرة"}:</strong>{" "}
                {entry.status === "unavailable" ? "تعذر التحقق من المالك" :
                  entry.policy.version === 0 ? "غير مهيأة — القبول غير متاح" :
                  (entry.policy.enabled ? "القبول متاح" : "القبول مغلق") + " — الإصدار " + entry.policy.version}
              </Typography.Paragraph>;
            })}
            <Link href="/policies/store-registration">إدارة سياسة القبول وسجلها</Link>
          </section>
        )}
        {policy && (
          <section aria-label="السياسة الحالية" style={{ marginBlockStart: 16 }}>
            <Typography.Paragraph>الإصدار: <strong>{policy.version}</strong> — المدينة: {policy.cityId}</Typography.Paragraph>
            <Typography.Paragraph>أقصى مدة إيقاف: {policy.maxPauseSeconds} ثانية؛ أقصى تحضير: {policy.maxPreparationMinutes} دقيقة.</Typography.Paragraph>
            <Typography.Paragraph>آخر تعديل بواسطة: {policy.changedByActor} — {policy.updatedAt}</Typography.Paragraph>
            <Typography.Paragraph>سبب التعديل الأخير: {policy.changeReason}</Typography.Paragraph>
          </section>
        )}
      </Card>
      {recoveryReady && endpoint && (
        <section id="city-fulfillment-policy" aria-label="طرق الاستلام والتوصيل حسب المدينة" style={{ marginBlockEnd: 16 }}>
          <Typography.Title level={3}>طرق الاستلام والتوصيل — DSH</Typography.Title>
          <Typography.Paragraph type="secondary">
            هذه سياسة المدينة لكل علاقة متجر، وليست تفويضًا للتوصيل أو قبولًا لاتفاقية مالية أو تفعيلًا للدفع.
          </Typography.Paragraph>
          <Space direction="vertical" style={{ width: "100%" }}>
            {(["MARKETPLACE", "DIRECT"] as const).map(relation =>
              <FulfillmentPolicyEditor key={JSON.stringify([actorId, city, relation])}
                actorId={actorId} city={city} relation={relation} disabled={draftLocked} />)}
          </Space>
        </section>
      )}
      {recoveryReady && endpoint && !draftLocked && <CityPolicyHistory key={actorId + ":" + city + ":" + (policy?.version ?? 0)}
        actorId={actorId} city={city} endpoint={endpoint} current={requiresRead ? null : policy}
        onDraft={policy && !pending && !requiresRead ? draftHistoricalLimits : undefined} />}
      <Card title="تغيير سياسة إتاحة المتاجر" style={{ marginBlockEnd: 16 }}>
        <Alert type="info" showIcon message="أثر القرار" style={{ marginBlockEnd: 12 }}
          description="يحدد القرار حدود التشغيل للمدينة المحددة؛ لا يغير العقود أو الطلبات السابقة ولا ينشر المتاجر." />
        {policy && maxPause !== null && maxPreparation !== null && <section aria-label="مقارنة القيم الحالية والمقترحة">
          <Typography.Paragraph>الإيقاف: {policy.maxPauseSeconds} ← {maxPause} ثانية</Typography.Paragraph>
          <Typography.Paragraph>التحضير: {policy.maxPreparationMinutes} ← {maxPreparation} دقيقة</Typography.Paragraph>
        </section>}
        {!policy && (
          <Checkbox checked={provision} disabled={draftLocked || requiresRead} onChange={event => {
            if (draftLocked || active.current) return;
            setProvision(event.target.checked);
            resetCommand();
          }}>
            تهيئة أول إصدار لمدينة نشطة عمدًا (expectedVersion=0). لا تعني حالة 503 غياب سياسة.
          </Checkbox>
        )}
        <Form layout="vertical" style={{ marginBlockStart: 16 }} onFinish={() => void apply()}>
          <Form.Item label="الحد الأعلى لإيقاف المتجر بالثواني">
            <InputNumber aria-label="حد الإيقاف بالثواني" style={{ width: "100%" }}
              min={0} max={31536000} precision={0} value={maxPause}
              disabled={draftLocked || (!policy && !provision)}
              onChange={value => { if (draftLocked || active.current) return; setMaxPause(value); resetCommand(); }} />
          </Form.Item>
          <Form.Item label="الحد الأعلى لوقت التحضير بالدقائق">
            <InputNumber aria-label="حد التحضير بالدقائق" style={{ width: "100%" }}
              min={0} max={1440} precision={0} value={maxPreparation}
              disabled={draftLocked || (!policy && !provision)}
              onChange={value => { if (draftLocked || active.current) return; setMaxPreparation(value); resetCommand(); }} />
          </Form.Item>
          <Form.Item label="سبب التغيير (يُسجّل عند المالك)">
            <Input.TextArea aria-label="سبب تغيير السياسة" value={reason} maxLength={300}
              disabled={draftLocked || (!policy && !provision)} rows={3}
              onChange={event => { if (draftLocked || active.current) return; setReason(event.target.value); resetCommand(); }} />
          </Form.Item>
          <Space wrap>
            <Button type="primary" htmlType="submit" loading={busy}
              disabled={!recoveryReady || busy || deliveryLocked || (!pending && !readyForChange)}>
              {uncertain ? "إعادة إرسال نفس العملية" : "اعتماد سياسة المدينة في DSH"}
            </Button>
            {uncertain && <Button type="default" disabled={!recoveryReady || busy} onClick={() => void readCurrent()}>
              قراءة الحالة لدى المالك
            </Button>}
          </Space>
        </Form>
        {pending && <Typography.Paragraph style={{ marginBlockStart: 12 }}>
          معرّف العملية الثابت للمصالحة: <code>{pending.operationId}</code>
          {uncertain ? " — احتفظ به؛ لا تغير الأمر إلى أن تتضح النتيجة." : null}
        </Typography.Paragraph>}
      </Card>
      </section>
      {message && <Alert type="success" showIcon message={message} role="status" />}
      {errorMessage && <Alert type="error" showIcon message={errorMessage} role="alert" />}
    </main>
  );
}
