"use client";


import { isPublicId, isStoreRelation, type OperatorStoreRegistrationChange, type OperatorStoreRegistrationPolicy, type OperatorStoreRegistrationPolicyHistoryPage, type StoreRelation, validOperatorStoreRegistrationChange } from "@bthwani/dsh";
import type { BrowserIdentitySession } from "@bthwani/identity";
import { Alert, Button, Card, Checkbox, Form, Input, Radio, Select, Space, Typography } from "antd";
import { useLayoutEffect, useRef, useState } from "react";
import { dshCommandLifetime } from "../command-recovery/dsh-command-settlement";
import type { PolicyCityDirectory } from "./policy-city-directory";
import { type RegistrationOverview, readRegistrationHistory, readRegistrationOverview, readStoreRegistrationPolicy, reconcileRegistrationPolicy, registrationPolicyRecovery } from "./store-registration-command";


export default function StoreRegistrationPolicyEditor({ session, canChange, directory = { cities: [], status: "unavailable" } }: Readonly<{
  session: BrowserIdentitySession;
  canChange: boolean;
  directory?: PolicyCityDirectory;
}>) {
  const actorId = session.actorId;
  const [city, setCity] = useState("");
  const [relation, setRelation] = useState<StoreRelation>("MARKETPLACE");
  const [policy, setPolicy] = useState<OperatorStoreRegistrationPolicy | null>(null);
  const [overview, setOverview] = useState<RegistrationOverview | null>(null);
  const [history, setHistory] = useState<OperatorStoreRegistrationPolicyHistoryPage | null>(null);
  const [historyError, setHistoryError] = useState("");
  const [enabled, setEnabled] = useState(false);
  const [termsVersion, setTermsVersion] = useState("");
  const [termsText, setTermsText] = useState("");
  const [reason, setReason] = useState("");
  const [reviewed, setReviewed] = useState(false);
  const [pending, setPending] = useState<OperatorStoreRegistrationChange | null>(null);
  const [needsRead, setNeedsRead] = useState(true);
  const [activity, setActivity] = useState<"read" | "overview" | "history" | "save" | null>(null);
  const busy = activity === "read" || activity === "save";
  const overviewBusy = activity === "overview";
  const historyBusy = activity === "history";
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [recoveryReady, setRecoveryReady] = useState(false);
  const active = useRef<AbortController | null>(null);
  const visit = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    const controller = new AbortController();
    visit.current = controller;
    try {
      const saved = registrationPolicyRecovery(actorId).read(window.sessionStorage);
      if (saved) {
        setCity(saved.cityId);
        setRelation(saved.relation);
        setPending(saved.change);
        setEnabled(saved.change.enabled);
        setTermsVersion(saved.change.termsVersion);
        setTermsText(saved.change.termsText);
        setReason(saved.change.reason);
        setError("توجد عملية حفظ غير مؤكدة. أعد نفس العملية للتحقق منها لدى DSH.");
      }
      setRecoveryReady(true);
    } catch {
      setError("تعذر استرداد سجل عملية التسجيل في جلسة المتصفح. لن تُرسل عملية جديدة.");
    }
    return () => {
      controller.abort();
      if (visit.current === controller) visit.current = null;
      active.current?.abort();
      active.current = null;
    };
  }, [actorId]);

  function start(kind: NonNullable<typeof activity>) {
    if (!recoveryReady || !visit.current || visit.current.signal.aborted || active.current) return null;
    const controller = new AbortController();
    active.current = controller;
    setActivity(kind);
    return controller;
  }
  function current(controller: AbortController) {
    return active.current === controller && !controller.signal.aborted && visit.current !== null && !visit.current.signal.aborted;
  }
  function finish(controller: AbortController) {
    if (!current(controller)) return;
    active.current = null;
    setActivity(null);
  }

  const validCity = isPublicId(city);
  const locked = !recoveryReady || busy || overviewBusy || historyBusy || pending !== null;
  const canWrite = canChange && recoveryReady && !!validCity && !needsRead && activity === null && pending === null && policy !== null &&
    validOperatorStoreRegistrationChange({
      operationId: "registration-form-validation", expectedVersion: policy.version,
      enabled, termsVersion, termsText, reason,
    }) && (!enabled || reviewed);

  function resetScope() {
    setHistory(null);
    setHistoryError("");
    setOverview(null);
    setPolicy(null);
    setPending(null);
    setNeedsRead(true);
    setTermsVersion("");
    setTermsText("");
    setReason("");
    setEnabled(false);
    setReviewed(false);
    setMessage("");
    setError("");
  }
  async function refresh(selectedCity = city, selectedRelation = relation) {
    if (!isPublicId(selectedCity)) return;
    const controller = start("read");
    if (!controller) return;
    setPolicy(null);
    setNeedsRead(true);
    setMessage("");
    setError("");
    setOverview(null);
    setHistory(null);
    setHistoryError("");
    try {
      const snapshot = await readStoreRegistrationPolicy(selectedCity, selectedRelation, session, controller.signal);
      if (!current(controller)) return;
      setPolicy(snapshot);
      setNeedsRead(false);
      if (pending) {
        // A matching current policy is not proof of this exact operation ID.
        setError("قراءة السياسة لا تؤكد معرّف العملية السابقة. أعد إرسال العملية نفسها للتحقق دون تكرار.");
      } else {
        setEnabled(snapshot.enabled);
        setTermsVersion(snapshot.termsVersion ?? "");
        setTermsText(snapshot.termsText ?? "");
        setReviewed(false);
        setReason("");
        setMessage(snapshot.version === 0 ?
          "لا توجد سياسة مسجلة؛ التسجيل مغلق، ويمكن إنشاء سياسة أولى بإصدار متوقع 0." :
          "تمت قراءة سياسة قبول المتاجر الحالية من DSH.");
      }
    } catch (cause) {
      if (!current(controller)) return;
      setNeedsRead(true);
      setPolicy(null);
      setError(cause instanceof Error ? cause.message : "تعذرت قراءة السياسة من DSH.");
    } finally {
      finish(controller);
    }
  }
  async function checkBothModels() {
    if (!isPublicId(city) || locked) return;
    const controller = start("overview");
    if (!controller) return;
    setOverview(null);
    setError("");
    try {
      const overview = await readRegistrationOverview(city, session, controller.signal);
      if (current(controller)) setOverview(overview);
    } catch {
      if (current(controller)) setError("تعذر قراءة حالتي تسجيل المتاجر من DSH. لم تُفترض أي حالة إتاحة.");
    } finally {
      finish(controller);
    }
  }

  async function viewHistory(older = false) {
    if (!validCity || locked || (older && !history?.nextBeforeVersion)) return;
    const controller = start("history");
    if (!controller) return;
    const cursor = older ? history?.nextBeforeVersion : undefined;
    setHistoryError("");
    try {
      const page = await readRegistrationHistory(city, relation, session, cursor, controller.signal);
      if (!current(controller)) return;
      setHistory(older && history ? {
        cityId: page.cityId, relation: page.relation,
        entries: [...history.entries, ...page.entries],
        ...(page.nextBeforeVersion ? { nextBeforeVersion: page.nextBeforeVersion } : {}),
      } : page);
    } catch {
      if (current(controller)) setHistoryError("تعذرت قراءة سجل السياسات من DSH؛ لم تُعرض سجلات تقديرية.");
    } finally {
      finish(controller);
    }
  }

  async function save() {
    if (!canChange || !validCity || activity !== null || (!pending && !canWrite)) return;
    const recovering = pending !== null;
    const controller = start("save");
    if (!controller) return;
    try {
      const proposed: OperatorStoreRegistrationChange = pending ?? {
        operationId: crypto.randomUUID(),
        expectedVersion: policy?.version ?? 0,
        enabled,
        termsVersion,
        termsText,
        reason,
      };
      let recovery: ReturnType<ReturnType<typeof registrationPolicyRecovery>["retain"]>;
      try {
        recovery = registrationPolicyRecovery(actorId).retain(window.sessionStorage, { cityId: city, relation, change: proposed });
      } catch {
        setRecoveryReady(false);
        setError("تعذر حفظ معرّف العملية بأمان. لم يُرسل التعديل.");
        return;
      }
      setPending(recovery.change);
      setMessage("");
      setError("");
      setOverview(null);
      setHistory(null);
      setHistoryError("");
      const lifetime = dshCommandLifetime("store-policy", session, controller.signal);
      const result = await reconcileRegistrationPolicy(recovery.cityId, recovery.relation, session, recovery.change, lifetime);
      if (!current(controller)) return;
      lifetime.requireCurrent();
      if (result.status === "confirmed" || (!recovering && result.status !== "unknown")) {
        try {
          registrationPolicyRecovery(actorId).clear(window.sessionStorage, recovery);
        } catch {
          setError("تعذر تحديث سجل العملية. أعد نفس العملية للتحقق، ولا تبدأ عملية جديدة.");
          return;
        }
      }
      if (result.status === "confirmed") {
        setPending(null);
        setPolicy(result.current);
        setEnabled(result.current.enabled);
        setTermsVersion(result.current.termsVersion ?? "");
        setTermsText(result.current.termsText ?? "");
        setReason("");
        setReviewed(false);
        setNeedsRead(false);
        setMessage(result.superseded ? "نجحت العملية، ثم عدّل مشغّل آخر السياسة." :
          result.replay ? "أكد DSH استعادة نتيجة العملية السابقة دون تكرار." :
            "تم حفظ سياسة قبول المتاجر والتحقق من قراءتها لدى DSH.");
        return;
      }
      if (result.status === "unknown" || recovering) {
        setError(result.status === "denied"
          ? "تعذر التحقق من صلاحيتك لاسترداد العملية. احتفظ بالعملية نفسها حتى استعادة الصلاحية."
          : "نتيجة التعديل غير مؤكدة. حافظنا على معرّف العملية ونصها؛ اقرأ DSH أو أعد المحاولة نفسها.");
        return;
      }
      setPending(null);
      if (result.status === "conflict" || result.status === "denied") {
        setNeedsRead(true);
        setPolicy(null);
        setError(result.status === "conflict" ?
          "تغيّر الإصدار أو استخدم معرّف العملية لطلب آخر. اقرأ سياسة DSH قبل إعادة المحاولة." :
          "رفض Identity الصلاحية أو جلسة المشغّل؛ لن نكرر العملية دون تحقق جديد.");
      } else {
        setError("رفض DSH البيانات. راجع الشروط والإصدار والسبب قبل الإرسال مجددًا.");
      }
    } catch {
      if (current(controller)) setError("تعذر تأكيد نتيجة العملية. أعد التحقق من السجل الأصلي.");
    } finally {
      finish(controller);
    }
  }

  return (
    <main style={{ maxWidth: 900, marginInline: "auto", paddingBlock: 24 }} dir="rtl">
      <Typography.Title level={1}>سياسة قبول المتاجر الجديدة</Typography.Title>
      <Typography.Paragraph>
        يملك DSH قبول المتاجر الجديدة لكل مدينة وطريقة عمل. هذه السياسة لا تنشر متجرًا،
        ولا تمنح دور التاجر في Identity، ولا تفعّل الطلبات أو أي تسوية لدى WLT.
        لا يستطيع تغييرها إلا مشغّل مفوّض بصلاحيتي <code>platform_policies</code> و<code>merchant</code>.
      </Typography.Paragraph>
      {!canChange && <Alert type="info" title="عرض فقط؛ يتطلب التعديل صلاحية التجار بالإضافة إلى صلاحية السياسات." />}
      <Alert type="info" showIcon style={{ marginBlockEnd: 16 }}
        title="نموذجان، سياسة قبول مستقلة لكل منهما"
        description="المباشر: ظهور صفحة المتجر عبر الرابط بعد النشر. السوق: أهلية الظهور في سوق بثواني بعد المراجعة. فتح التسجيل لا يوافق تلقائيًا على نشر المتجر أو اتفاقية WLT؛ العمولة والاشتراك والتحصيل والتوصيل ليست مشتقة من النموذج." />
      <Card title="تحديد المدينة وطريقة عمل المتجر" style={{ marginBlockEnd: 16 }}>
        <Form layout="vertical" onFinish={() => void refresh()}>
          <Form.Item label="المدينة">
            <Select aria-label="اختيار مدينة قبول المتاجر" showSearch optionFilterProp="label"
              value={city || null} options={[...directory.cities]}
              disabled={locked || directory.cities.length === 0} placeholder="اختر مدينة الخدمة"
              onChange={value => {
                if (locked || active.current) return;
                const selectedCity = value ?? "";
                setCity(selectedCity);
                resetScope();
                if (isPublicId(selectedCity)) void refresh(selectedCity, relation);
              }} />
          </Form.Item>
          {directory.status === "unavailable" && <Alert type="warning" showIcon
            title="تعذر تحميل المدن من الخدمة المالكة. أعد تحميل الصفحة أو اقرأ مدينة معروفة." />}
          {directory.status === "current" && directory.cities.length === 0 && <Alert type="info"
            title="لا توجد مدن خدمة نشطة حاليًا." />}
          <details style={{ marginBlockEnd: 12 }}>
            <summary>قراءة مدينة معروفة أو مراجعة سجل تاريخي</summary>
            <Input aria-label="معرّف مدينة قبول المتاجر" value={city} maxLength={64}
              disabled={locked} onChange={event => { if (!locked && !active.current) { setCity(event.target.value); resetScope(); } }} />
          </details>
          <Form.Item label="طريقة العمل">
            <Radio.Group value={relation} disabled={locked} onChange={event => {
              if (locked || active.current) return;
              const selectedRelation: unknown = event.target.value;
              if (!isStoreRelation(selectedRelation)) return;
              setRelation(selectedRelation);
              resetScope();
              if (isPublicId(city)) void refresh(city, selectedRelation);
            }}>
              <Radio value="MARKETPLACE">داخل سوق بثواني</Radio>
              <Radio value="DIRECT">متجر مباشر</Radio>
            </Radio.Group>
          </Form.Item>
          <Button htmlType="submit" disabled={!recoveryReady || !validCity || busy || overviewBusy} loading={busy}>قراءة السياسة من DSH</Button>
        </Form>
        <Button style={{ marginBlockStart: 12 }} disabled={!isPublicId(city) || locked}
          loading={overviewBusy} onClick={() => void checkBothModels()}>
          عرض حالة قبول المباشر والسوق معًا
        </Button>
        {overview && (
          <section aria-label="حالة قبول النموذجين لدى DSH" style={{
            display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
            gap: 10, marginBlockStart: 12,
          }}>
            {(["DIRECT", "MARKETPLACE"] as const).map(model => {
              const entry = overview[model];
              return (
                <Card size="small" key={model} title={model === "DIRECT" ? "المباشر" : "سوق بثواني"}>
                  {entry.status === "unavailable" ? (
                    <Typography.Text type="warning">تعذرت القراءة؛ الإتاحة غير مؤكدة.</Typography.Text>
                  ) : entry.policy.version === 0 ? (
                    <Typography.Text>غير مُهيأ؛ التسجيل غير متاح.</Typography.Text>
                  ) : (
                    <>
                      <Typography.Paragraph>
                        {entry.policy.enabled ? "التسجيل متاح" : "التسجيل مغلق"}
                      </Typography.Paragraph>
                      <Typography.Text type="secondary">
                        السياسة {entry.policy.version} — الشروط {entry.policy.termsVersion}
                      </Typography.Text>
                    </>
                  )}
                </Card>
              );
            })}
          </section>
        )}
        {policy && (
          <section aria-label="السياسة الفعلية لدى DSH" style={{ marginBlockStart: 14 }}>
            <Typography.Paragraph>
              المدينة: {policy.cityId} — النموذج: {policy.relation === "DIRECT" ? "المباشر" : "السوق"} —
              الإصدار: <strong>{policy.version}</strong> —
              الحالة: {policy.enabled ? "قبول التسجيل متاح" : "قبول التسجيل مغلق"}
            </Typography.Paragraph>
            {policy.version > 0 ? (
              <>
                <Typography.Paragraph>إصدار الشروط: {policy.termsVersion}</Typography.Paragraph>
                <Typography.Paragraph style={{ whiteSpace: "pre-wrap" }}>{policy.termsText}</Typography.Paragraph>
                <Typography.Paragraph>
                  آخر تعديل: {policy.changedByActor} — {policy.updatedAt}
                </Typography.Paragraph>
                <Typography.Paragraph>سبب التعديل: {policy.changeReason}</Typography.Paragraph>
              </>
            ) : (
              <Typography.Paragraph>
                لا توجد سياسة مسجلة لهذا النموذج في المدينة؛ التسجيل غير متاح حتى اعتماد السياسة.
              </Typography.Paragraph>
            )}
          </section>
        )}
      </Card>
      <Card title="سجل قرارات قبول المتاجر — DSH" style={{ marginBlockEnd: 16 }}>
        <Typography.Paragraph>
          سجل قراءة فقط للتغييرات المحفوظة في DSH. لا تُختلق إصدارات أقدم من بدء سجل الأوامر
          غير القابل للتعديل، ولا يغيّر العرض الحقوق أو تسجيل المتاجر.
        </Typography.Paragraph>
        <Button disabled={!validCity || locked} loading={historyBusy}
          onClick={() => void viewHistory(false)}>
          عرض سجل هذا النموذج والمدينة
        </Button>
        {history && (
          <section aria-label="سجل سياسات التسجيل" style={{ marginBlockStart: 12 }}>
            {history.entries.length === 0 ? (
              <Typography.Paragraph>لا توجد أوامر تغيير محفوظة لهذا النموذج.</Typography.Paragraph>
            ) : history.entries.map(entry => (
              <Card key={entry.version} size="small" style={{ marginBlockEnd: 8 }}>
                <Typography.Text strong>الإصدار {entry.version} — {entry.enabled ? "السماح بالتسجيل" : "إغلاق التسجيل"}</Typography.Text>
                <Typography.Paragraph style={{ marginBlockEnd: 0 }}>
                  الشروط: {entry.termsVersion} — المشغّل: {entry.changedByActor}
                </Typography.Paragraph>
                <Typography.Paragraph style={{ marginBlockEnd: 0 }}>السبب: {entry.changeReason}</Typography.Paragraph>
                <Typography.Text type="secondary">التاريخ: {entry.updatedAt}</Typography.Text>
              </Card>
            ))}
            {history.nextBeforeVersion && (
              <Button disabled={locked} loading={historyBusy}
                onClick={() => void viewHistory(true)}>
                عرض الإصدارات الأقدم
              </Button>
            )}
          </section>
        )}
        {historyError && <Alert type="error" showIcon role="alert" title={historyError}
          style={{ marginBlockStart: 12 }} />}
      </Card>
      <Card title="تحديث سياسة التسجيل">
        {!pending && needsRead && <Typography.Paragraph type="secondary" role="status">
          {busy ? "جارٍ قراءة السياسة الحالية من DSH…" : !validCity ? "اختر المدينة وطريقة العمل لإتاحة تحرير السياسة." :
            "لا يمكن تعديل السياسة قبل قراءة إصدارها الحالي. اضغط قراءة السياسة من DSH لإعادة المحاولة."}
        </Typography.Paragraph>}
        <Alert type="info" showIcon style={{ marginBlockEnd: 16 }}
          title="نطاق أثر القرار"
          description="يسري القرار على تسجيل المتاجر الجديدة في المدينة وطريقة العمل المحددتين فقط. لا يغير النشر الحالي أو شروط الاتفاقيات القائمة أو الطلبات السابقة." />
        <Form layout="vertical" onFinish={() => void save()}>
          <Form.Item label="حالة قبول متاجر جديدة">
            <Checkbox checked={enabled} disabled={!canChange || locked || needsRead || !policy} onChange={event => {
              setEnabled(event.target.checked);
              setReviewed(false);
            }}>
              السماح بإنشاء متاجر جديدة لهذه المدينة وطريقة العمل فقط
            </Checkbox>
          </Form.Item>
          <Form.Item label="إصدار الشروط القانونية المعتمد">
            <Input aria-label="إصدار شروط قبول المتاجر" value={termsVersion} maxLength={80}
              disabled={!canChange || locked || needsRead} onChange={event => {
                setTermsVersion(event.target.value);
                setReviewed(false);
              }}
              placeholder="مثال: merchant-terms-v1" />
          </Form.Item>
          <Form.Item label="نص الشروط الذي سيقرأه التاجر قبل الموافقة">
            <Input.TextArea aria-label="نص شروط تسجيل المتجر" value={termsText} rows={5}
              maxLength={4000} disabled={!canChange || locked || needsRead}
              onChange={event => {
                setTermsText(event.target.value);
                setReviewed(false);
              }} />
          </Form.Item>
          <Form.Item label="سبب القرار (سجل تدقيق DSH)">
            <Input.TextArea aria-label="سبب قرار قبول المتاجر" value={reason} maxLength={300}
              rows={2} disabled={!canChange || locked || needsRead}
              onChange={event => setReason(event.target.value)} />
          </Form.Item>
          {enabled && (
            <Checkbox checked={reviewed} disabled={!canChange || locked || needsRead} onChange={event => setReviewed(event.target.checked)}>
              أؤكد مراجعة الشروط والمدينة وطريقة العمل قبل السماح بانضمام متاجر جديدة.
            </Checkbox>
          )}
          <Space wrap style={{ marginBlockStart: 16 }}>
            <Button type="primary" htmlType="submit" loading={busy}
              disabled={!canChange || !recoveryReady || busy || (!pending && !canWrite)}>
              {pending ? "إعادة العملية نفسها دون تكرار" : "حفظ سياسة قبول المتاجر في DSH"}
            </Button>
            {pending && <Button disabled={busy} onClick={() => void refresh()}>التحقق من نتيجة العملية لدى DSH</Button>}
          </Space>
          {pending && (
            <Typography.Paragraph style={{ marginBlockStart: 12 }}>
              معرّف العملية المحفوظ: <code>{pending.operationId}</code>. لا يتم إنشاء معرّف جديد حتى تتضح نتيجتها.
            </Typography.Paragraph>
          )}
        </Form>
      </Card>
      {message && <Alert type="success" showIcon role="status" title={message} style={{ marginBlockStart: 12 }} />}
      {error && <Alert type="error" showIcon role="alert" title={error} style={{ marginBlockStart: 12 }} />}
    </main>
  );
}
