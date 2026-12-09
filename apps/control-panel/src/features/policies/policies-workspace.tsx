import { type CityDeliveryPolicyState, type CityStoreOperationalPolicy, type CityStoreOperationalPolicyChange, createBrowserOperatorPolicies, dshDevelopmentBrowserOrigin, isPublicId, prepareCityStoreOperationalPolicyChange } from "@bthwani/dsh";
import { type BrowserOperatorWorkspaceAccess, identityDevelopmentBrowserOrigin, operatorOperationScopesPresent } from "@bthwani/identity";
import { useLayoutEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { OperatorAlert, OperatorButton, OperatorCard } from "../../components/operator-ui";
import { dshCommandLifetime } from "../command-recovery/dsh-command-settlement.ts";
import { cityPolicyRecovery, type PendingCityPolicy, reconcileCityPolicy } from "./city-policy-command";
import CityPolicyHistory from "./city-policy-history";
import DeliveryPolicyPreview from "./delivery-policy-preview";
import FulfillmentPolicyEditor from "./fulfillment-policy-editor";
import styles from "./policies-workspace.module.css";
import type { PolicyCityDirectory } from "./policy-city-directory";
import { type RegistrationOverview, readRegistrationOverview } from "./store-registration-command";

function parseIntOrNull(raw: string): number | null {
  if (raw.trim() === "") return null;
  const n = Number(raw);
  return Number.isInteger(n) ? n : null;
}


export default function PoliciesWorkspace({ access, directory }: Readonly<{
  access: BrowserOperatorWorkspaceAccess;
  directory: PolicyCityDirectory;
}>) {
  const { session } = access;
  const canChangeOperational = operatorOperationScopesPresent(access, "replaceCityStoreOperationalPolicy");
  const canChangeDelivery = operatorOperationScopesPresent(access, "replaceCityDeliveryPolicy");
  const canChangeFulfillment = operatorOperationScopesPresent(access, "replaceCityFulfillmentPolicy");
  const actorId = session.actorId;
  const [city, setCity] = useState("");
  const [policy, setPolicy] = useState<CityStoreOperationalPolicy | null>(null);
  const [admission, setAdmission] = useState<RegistrationOverview | null>(null);
  const [delivery, setDelivery] = useState<CityDeliveryPolicyState | "unavailable" | null>(null);
  const [maxPause, setMaxPause] = useState<number | null>(null);
  const [maxPreparation, setMaxPreparation] = useState<number | null>(null);
  const [reason, setReason] = useState("");
  const [provision, setProvision] = useState(false);
  const [unconfigured, setUnconfigured] = useState(false);
  const [pending, setPending] = useState<CityStoreOperationalPolicyChange | null>(null);
  const [requiresRead, setRequiresRead] = useState(false);
  const [busy, setBusy] = useState(false);
  const [deliveryLocked, setDeliveryLocked] = useState(false);
  const [message, setMessage] = useState("");
  const [errorMessage, setErrorMessage] = useState("");

  const [recoveryReady, setRecoveryReady] = useState(false);
  const active = useRef<AbortController | null>(null);

  useLayoutEffect(() => {
    try {
      const restored = cityPolicyRecovery(actorId).read(window.sessionStorage);
      if (restored) {
        setCity(restored.cityId);
        setPending(restored.change);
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

  const validCity = isPublicId(city);
  let draft: Readonly<CityStoreOperationalPolicyChange> | null = null;
  if (canChangeOperational && recoveryReady && !requiresRead && validCity && (policy !== null || (unconfigured && provision))) {
    try {
      draft = prepareCityStoreOperationalPolicyChange({
        operationId: "draft-policy", expectedVersion: policy?.version ?? 0,
        maxPauseSeconds: maxPause, maxPreparationMinutes: maxPreparation, reason,
      });
    } catch { /* Only the owner contract admits a candidate. */ }
  }
  const readyForChange = draft !== null && pending === null;
  const draftLocked = !recoveryReady || busy || pending !== null || deliveryLocked;
  const operationalLocked = !canChangeOperational || draftLocked;

  function resetCommand() {
    setMessage("");
    setErrorMessage("");
  }

  function selectCity(value: string) {
    if (draftLocked || active.current) return;
    setCity(value);
    setPolicy(null);
    setUnconfigured(false);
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
    if (!recoveryReady || !validCity || busy || deliveryLocked || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    const isCurrent = () => active.current === controller && !controller.signal.aborted;
    setBusy(true);
    resetCommand();
    setPolicy(null);
    setUnconfigured(false);
    setProvision(false);
    setRequiresRead(true);
    if (!pending) {
      setMaxPause(null);
      setMaxPreparation(null);
      setReason("");
    }
    setAdmission(null);
    setDelivery(null);
    try {
      const lifetime = dshCommandLifetime("store-policy", session, controller.signal);
      lifetime.requireCurrent();
      const owner = createBrowserOperatorPolicies(identityDevelopmentBrowserOrigin, dshDevelopmentBrowserOrigin, session);
      const [response, overview, radius] = await Promise.allSettled([
        owner.operational(city, lifetime.signal),
        pending ? Promise.resolve(null) : readRegistrationOverview(city, session, lifetime.signal),
        pending ? Promise.resolve(null) : owner.delivery(city, lifetime.signal),
      ]);
      if (!isCurrent()) return;
      if ((response.status === "rejected" && lifetime.refusal(response.reason).status === "denied") ||
          (radius.status === "rejected" && lifetime.refusal(radius.reason).status === "denied")) {
        setRequiresRead(true);
        throw new Error("Identity لا يثبت صلاحية إدارة السياسات الحالية.");
      }
      if (response.status === "fulfilled") lifetime.admit(response.value.expiresAt);
      if (radius.status === "fulfilled" && radius.value) lifetime.admit(radius.value.expiresAt);
      lifetime.requireCurrent();
      if (!pending) {
        if (overview.status === "fulfilled") setAdmission(overview.value);
        setDelivery(radius.status === "fulfilled" && radius.value ? radius.value.value : "unavailable");
      }
      if (response.status === "rejected") throw new Error("تعذر التحقق من سياسة إتاحة المتاجر لدى DSH. أعد القراءة قبل التعديل.");
      const document = response.value.value;
      if (document.version === 0) {
        setUnconfigured(true);
        setRequiresRead(false);
        setMessage("تم التحقق من أن المدينة نشطة ولم تُهيأ سياسة الإتاحة بعد.");
        return;
      }
      if (!("maxPauseSeconds" in document)) throw new Error("أعاد DSH بيانات سياسة غير معتمدة.");
      const current = document;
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
      setUnconfigured(false);
      setProvision(false);
      setRequiresRead(true);
      setErrorMessage(error instanceof Error ? error.message : "تعذر قراءة السياسة.");
    } finally {
      if (isCurrent()) { active.current = null; setBusy(false); }
    }
  }

  function draftHistoricalLimits(entry: CityStoreOperationalPolicy) {
    if (!policy || operationalLocked || active.current || requiresRead ||
        entry.cityId !== city || policy.cityId !== city || entry.version >= policy.version) return;
    setMaxPause(entry.maxPauseSeconds);
    setMaxPreparation(entry.maxPreparationMinutes);
    setReason("");
    resetCommand();
    setMessage("تم نقل القيم التاريخية إلى مسودة فقط. أدخل سببًا جديدًا واعتمدها إذا أردت تغيير السياسة.");
  }

  async function apply() {
    if (!canChangeOperational || !recoveryReady || !validCity || busy || deliveryLocked || active.current) return;
    let change = pending;
    const recovering = change !== null;
    if (!change) {
      if (!draft || !readyForChange) return;
      change = { ...draft, operationId: crypto.randomUUID() };
    }
    let attempt: PendingCityPolicy;
    try {
      attempt = cityPolicyRecovery(actorId).retain(window.sessionStorage, { cityId: city, change });
    } catch {
      setRecoveryReady(false);
      setErrorMessage("تعذر حفظ أمر السياسة الأصلي أو التحقق منه؛ لم يُرسل الطلب.");
      return;
    }
    const controller = new AbortController();
    active.current = controller;
    const isCurrent = () => active.current === controller && !controller.signal.aborted;
    setPending(attempt.change);
    setBusy(true);
    resetCommand();
    try {
      const lifetime = dshCommandLifetime("store-policy", session, controller.signal);
      const result = await reconcileCityPolicy(city, session, attempt.change, lifetime);
      if (!isCurrent()) return;
      lifetime.requireCurrent();
      if (result.status === "confirmed") {
        cityPolicyRecovery(actorId).clear(window.sessionStorage, attempt);
        setPolicy(result.current);
        setUnconfigured(false);
        setMaxPause(result.current.maxPauseSeconds);
        setMaxPreparation(result.current.maxPreparationMinutes);
        setReason("");
        setPending(null);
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
        setUnconfigured(false);
        setProvision(false);
        setRequiresRead(true);
      }
      if (result.status === "unknown" || recovering) {
        setErrorMessage(result.status === "denied"
          ? "تعذّر التحقق من الصلاحية لاسترداد العملية. احتفظ بمعرّفها حتى استعادة الصلاحية."
          : "نتيجة التعديل غير مؤكدة. أعد إرسال الأمر بنفس المعرّف للتحقق منه.");
        return;
      }
      cityPolicyRecovery(actorId).clear(window.sessionStorage, attempt);
      setPending(null);
      if (result.status === "conflict") {
        setPolicy(null);
        setUnconfigured(false);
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
    <section className={styles.workspace} aria-labelledby="policies-title">
      <header className={styles.header}>
        <div>
          <span className={styles.eyebrow}>إدارة المنصة</span>
          <h1 id="policies-title">السياسات</h1>
          <p>اضبط شروط التشغيل والقبول والتوصيل حسب مدينة الخدمة، وراجع أثر كل قرار قبل اعتماده.</p>
        </div>
        <div className={styles.scope}>
          <span>مدن الخدمة</span>
          <strong>{directory.status === "unavailable" ? "تعذر التحقق" : directory.cities.length === 0 ? "لا توجد مدن نشطة" : new Intl.NumberFormat("ar-YE").format(directory.cities.length)}</strong>
        </div>
      </header>
      {access.grants.includes("operations") && access.grants.includes("platform_policies") &&
        <Link to="/policies/stage-targets">اعتماد سياسة توقيت مراحل الطلب</Link>}
      <section id="city-availability-policy" aria-labelledby="city-policy-title" className={styles.anchor}>
        <OperatorCard size="small" className={styles.selection ?? ""}>
          <h2 id="city-policy-title">حدد نطاق العمل</h2>
          <p className={styles.muted}>اختر المدينة ثم اقرأ سياساتها الحالية قبل تعديلها.</p>
          <form onSubmit={event => { event.preventDefault(); void readCurrent(); }}>
            <div className={styles.cityControls}>
              <div className="op-field">
                <label className="op-field__label" htmlFor="policies-city-select">المدينة</label>
                <select id="policies-city-select" className="op-select" aria-label="اختيار المدينة"
                  value={city} disabled={draftLocked || directory.cities.length === 0}
                  onChange={event => selectCity(event.target.value)}>
                  <option value="">اختر مدينة الخدمة</option>
                  {directory.cities.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
                </select>
              </div>
              <OperatorButton variant="primary" type="submit" disabled={!recoveryReady || !validCity || busy || deliveryLocked} loading={busy}>قراءة سياسات المدينة الحالية</OperatorButton>
            </div>
            {directory.status === "unavailable" && <OperatorAlert type="warning"
              title="تعذر تحميل المدن من الخدمة المالكة. أعد تحميل الصفحة أو اقرأ مدينة معروفة." />}
            {directory.status === "current" && directory.cities.length === 0 && <OperatorAlert type="info"
              title="لا توجد مدن خدمة نشطة حاليًا." description="يمكنك مراجعة سياسة مدينة معروفة أو العودة بعد تفعيل المدن." />}
            <details className={styles.advanced}>
              <summary>خيارات متقدمة: قراءة مدينة معروفة أو سجل تاريخي</summary>
              <input className="op-input" aria-label="معرّف المدينة" value={city} maxLength={64}
                disabled={draftLocked} onChange={event => selectCity(event.target.value)} />
            </details>
          </form>
        </OperatorCard>
        <div className={styles.feedback}>
          {message && <OperatorAlert type="success" title={message} />}
          {errorMessage && <OperatorAlert type="error" title={errorMessage} />}
        </div>
        <div className={styles.columns}>
          <section className={styles.editorColumn} aria-label="السياسات التشغيلية للمدينة">
            <OperatorCard size="small" title="إتاحة المتاجر ووقت التحضير">
              {policy && <section aria-label="السياسة الحالية">
                <dl className={styles.facts}>
                  <div><dt>حد الإيقاف الحالي</dt><dd>{policy.maxPauseSeconds} ثانية</dd></div>
                  <div><dt>حد التحضير الحالي</dt><dd>{policy.maxPreparationMinutes} دقيقة</dd></div>
                </dl>
                <details className={styles.advanced}>
                  <summary>تفاصيل الإصدار والتدقيق</summary>
                  <p>الإصدار: {policy.version} — المدينة: {policy.cityId}</p>
                  <p>آخر تعديل بواسطة: {policy.changedByActor} — <time dateTime={policy.updatedAt}>{policy.updatedAt}</time></p>
                  <p>سبب التعديل الأخير: {policy.changeReason}</p>
                </details>
              </section>}
              {!policy && !pending && (unconfigured
                ? <OperatorAlert type="info" title="لم تُهيأ سياسة إتاحة المتاجر لهذه المدينة بعد." description="لا توجد حدود نافذة. يجب اعتماد أول إصدار صراحةً." />
                : <p className={styles.muted}>اقرأ سياسة المدينة لعرض القيم الحالية. لا تُفترض قيم عند تعذر التحقق.</p>)}
              <OperatorAlert type="info" title="أثر القرار"
                description="يحدد حدود التشغيل للمدينة المحددة؛ لا يغير العقود أو الطلبات السابقة ولا ينشر المتاجر." />
              {policy && maxPause !== null && maxPreparation !== null && <section className={styles.comparison} aria-label="مقارنة القيم الحالية والمقترحة">
                <strong>مقارنة قبل الاعتماد</strong>
                <p>الإيقاف: {policy.maxPauseSeconds} ← {maxPause} ثانية</p>
                <p>التحضير: {policy.maxPreparationMinutes} ← {maxPreparation} دقيقة</p>
              </section>}
              {!canChangeOperational && <OperatorAlert type="info" title="عرض فقط؛ يتطلب التعديل صلاحية العمليات بالإضافة إلى صلاحية السياسات." />}
              {unconfigured && !policy && !pending && <div className={styles.advanced}>
                <label className="op-check">
                  <input type="checkbox" checked={provision} disabled={operationalLocked || requiresRead} onChange={event => {
                    if (operationalLocked || active.current) return;
                    setProvision(event.target.checked);
                    resetCommand();
                  }} />
                  <span>تهيئة أول إصدار للمدينة بعد التحقق من عدم وجود سياسة.</span>
                </label>
              </div>}
              <form className={styles.editForm} onSubmit={event => { event.preventDefault(); void apply(); }}>
                <div className={styles.fields}>
                  <div className="op-field">
                    <label className="op-field__label" htmlFor="policies-max-pause">الحد الأعلى لإيقاف المتجر بالثواني</label>
                    <input id="policies-max-pause" type="number" step={1} className="op-input" aria-label="حد الإيقاف بالثواني"
                      min={0} max={31536000} value={maxPause ?? ""}
                      disabled={operationalLocked || (!policy && !provision)}
                      onChange={event => { if (operationalLocked || active.current) return; setMaxPause(parseIntOrNull(event.target.value)); resetCommand(); }} />
                  </div>
                  <div className="op-field">
                    <label className="op-field__label" htmlFor="policies-max-prep">الحد الأعلى لوقت التحضير بالدقائق</label>
                    <input id="policies-max-prep" type="number" step={1} className="op-input" aria-label="حد التحضير بالدقائق"
                      min={0} max={1440} value={maxPreparation ?? ""}
                      disabled={operationalLocked || (!policy && !provision)}
                      onChange={event => { if (operationalLocked || active.current) return; setMaxPreparation(parseIntOrNull(event.target.value)); resetCommand(); }} />
                  </div>
                </div>
                <div className="op-field">
                  <label className="op-field__label" htmlFor="policies-change-reason">سبب التغيير (يُسجّل في سجل السياسة)</label>
                  <textarea id="policies-change-reason" className="op-textarea" aria-label="سبب تغيير السياسة" value={reason} maxLength={300}
                    disabled={operationalLocked || (!policy && !provision)} rows={3}
                    onChange={event => { if (operationalLocked || active.current) return; setReason(event.target.value); resetCommand(); }} />
                </div>
                <div className="op-row">
                  <OperatorButton variant="primary" type="submit" loading={busy}
                    disabled={!canChangeOperational || !recoveryReady || busy || deliveryLocked || (!pending && !readyForChange)}>
                    {pending ? "إعادة إرسال نفس العملية للتحقق" : "اعتماد سياسة المدينة"}
                  </OperatorButton>
                  {pending && <OperatorButton disabled={!recoveryReady || busy} onClick={() => void readCurrent()}>
                    قراءة الحالة الحالية
                  </OperatorButton>}
                </div>
              </form>
              {pending && <details className={styles.advanced}>
                <summary>مرجع العملية قيد التحقق</summary>
                <p className={styles.reference}><code>{pending.operationId}</code></p>
                {pending && <p>لا تغير الأمر إلى أن تتضح النتيجة.</p>}
              </details>}
            </OperatorCard>
            {delivery && <OperatorCard size="small" title="نطاق التوصيل والتعرفة">
              {delivery === "unavailable" ? <OperatorAlert type="warning" title="تعذر التحقق من نطاق التوصيل الفعلي." /> : <>
                {delivery.version === 0 ? <OperatorAlert type="info" title="لم تُنشأ سياسة توصيل لهذه المدينة بعد." /> : <>
                  <dl className={styles.facts}>
                    <div><dt>المسافة الجغرافية القصوى</dt><dd>{delivery.radiusMetres} متر</dd></div>
                    <div><dt>الإصدار</dt><dd>{delivery.version}</dd></div>
                  </dl>
                  <p className={styles.muted}>آخر تحديث: <time dateTime={delivery.updatedAt}>{delivery.updatedAt}</time></p>
                </>}
                <DeliveryPolicyPreview key={JSON.stringify([actorId, session.familyId, city, delivery.version])}
                  policy={delivery} session={session} canChange={canChangeDelivery} disabled={busy || pending !== null}
                  onLockChange={setDeliveryLocked} onCommitted={current => { setDelivery(current); setMessage("تم حفظ سياسة التوصيل والتحقق من الإصدار الحالي."); }}
                  onDenied={() => { setDelivery(null); setAdmission(null); setPolicy(null); setUnconfigured(false); setProvision(false); setRequiresRead(true); }} />
              </>}
              <p className={styles.muted}>التعرفة هنا تقديرية في بيئة التطوير؛ لا تعني تفعيل تسعيرة الدفع.</p>
            </OperatorCard>}
            <section id="city-fulfillment-policy" aria-labelledby="fulfillment-title" className={styles.anchor}>
              <h2 id="fulfillment-title">طرق الاستلام والتوصيل</h2>
              {recoveryReady && validCity ? <>
                <p className={styles.muted}>تُضبط لكل علاقة متجر. لا تمنح تفويضًا أو تفعّل الدفع.</p>
                <div className={styles.editorColumn}>
                  {(["MARKETPLACE", "DIRECT"] as const).map(relation =>
                    <FulfillmentPolicyEditor key={JSON.stringify([actorId, session.familyId, city, relation])}
                      session={session} city={city} relation={relation} canChange={canChangeFulfillment} disabled={draftLocked} />)}
                </div>
              </> : <p className={styles.muted}>حدد مدينة لعرض خياراتها.</p>}
            </section>
            {recoveryReady && validCity && !draftLocked && <CityPolicyHistory key={JSON.stringify([actorId, session.familyId, city, policy?.version ?? 0])}
              session={session} city={city} current={requiresRead ? null : policy}
              onDraft={canChangeOperational && policy && !pending && !requiresRead ? draftHistoricalLimits : undefined} />}
          </section>
          <aside className={styles.directory} aria-labelledby="policy-directory-title">
            <h2 id="policy-directory-title">مجالات السياسات</h2>
            <ul className={styles.policyList}>
              <li>
                <strong>قبول المتاجر الجديدة</strong>
                <p>شروط قبول المتاجر المباشرة ومتاجر السوق، لكل مدينة على حدة.</p>
                {admission && <dl className={styles.admission}>
                  {(["MARKETPLACE", "DIRECT"] as const).map(relation => {
                    const entry = admission[relation];
                    return <div key={relation}>
                      <dt>{relation === "MARKETPLACE" ? "متاجر السوق" : "المتاجر المباشرة"}</dt>
                      <dd>{entry.status === "unavailable" ? "تعذر التحقق" : entry.policy.version === 0 ? "غير مهيأة" : (entry.policy.enabled ? "القبول متاح" : "القبول مغلق") + " — الإصدار " + entry.policy.version}</dd>
                    </div>;
                  })}
                </dl>}
                <Link to="/policies/store-registration">إدارة القبول وسجله</Link>
                <Link to="/merchants/joining">مراجعة المتاجر غير المنشورة (بصلاحية إدارة التجار)</Link>
              </li>
              <li>
                <strong>أزمنة مراحل الطلبات</strong>
                <p>لم تتوفر إدارة أزمنة المراحل بعد.</p>
              </li>
              <li>
                <strong>المالية والاتفاقيات</strong>
                <p>لا يمكن تحرير العمولة أو الاشتراك أو التسويات من هذه الصفحة. إعداد قبول المتاجر لا ينشئ اتفاقًا ماليًا.</p>
              </li>
              <li>
                <strong>نطاق الخدمة وطرق الاستلام</strong>
                <p>يُضبط النطاق والتوصيل حسب المدينة، بصورة مستقلة عن قبول المتجر.</p>
                <a href="#city-fulfillment-policy">الانتقال إلى طرق الاستلام والتوصيل</a>
              </li>
            </ul>
          </aside>
        </div>
      </section>
    </section>
  );
}
