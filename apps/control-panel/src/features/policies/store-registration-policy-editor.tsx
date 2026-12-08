import { isPublicId, isStoreRelation, type OperatorStoreRegistrationChange, type OperatorStoreRegistrationPolicy, type OperatorStoreRegistrationPolicyHistoryPage, type StoreRelation, validOperatorStoreRegistrationChange } from "@bthwani/dsh";
import type { BrowserIdentitySession } from "@bthwani/identity";
import { useLayoutEffect, useRef, useState } from "react";
import { OperatorAlert, OperatorButton, OperatorCard } from "../../components/operator-ui";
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
    <main style={{ maxWidth: 900, marginInline: "auto", paddingBlock: 24 }} className="op-stack op-stack--lg" dir="rtl">
      <h1>سياسة قبول المتاجر الجديدة</h1>
      <p>
        يملك DSH قبول المتاجر الجديدة لكل مدينة وطريقة عمل. هذه السياسة لا تنشر متجرًا،
        ولا تمنح دور التاجر في Identity، ولا تفعّل الطلبات أو أي تسوية لدى WLT.
        لا يستطيع تغييرها إلا مشغّل مفوّض بصلاحيتي <code>platform_policies</code> و<code>merchant</code>.
      </p>
      {!canChange && <OperatorAlert type="info" title="عرض فقط؛ يتطلب التعديل صلاحية التجار بالإضافة إلى صلاحية السياسات." />}
      <OperatorAlert type="info"
        title="نموذجان، سياسة قبول مستقلة لكل منهما"
        description="المباشر: ظهور صفحة المتجر عبر الرابط بعد النشر. السوق: أهلية الظهور في سوق بثواني بعد المراجعة. فتح التسجيل لا يوافق تلقائيًا على نشر المتجر أو اتفاقية WLT؛ العمولة والاشتراك والتحصيل والتوصيل ليست مشتقة من النموذج." />
      <OperatorCard title="تحديد المدينة وطريقة عمل المتجر">
        <form onSubmit={event => { event.preventDefault(); void refresh(); }} className="op-stack">
          <div className="op-field">
            <label className="op-field__label" htmlFor="store-reg-city-select">المدينة</label>
            <select id="store-reg-city-select" className="op-select" aria-label="اختيار مدينة قبول المتاجر"
              value={city} disabled={locked || directory.cities.length === 0}
              onChange={event => {
                if (locked || active.current) return;
                const selectedCity = event.target.value;
                setCity(selectedCity);
                resetScope();
                if (isPublicId(selectedCity)) void refresh(selectedCity, relation);
              }}>
              <option value="">اختر مدينة الخدمة</option>
              {directory.cities.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
            </select>
          </div>
          {directory.status === "unavailable" && <OperatorAlert type="warning"
            title="تعذر تحميل المدن من الخدمة المالكة. أعد تحميل الصفحة أو اقرأ مدينة معروفة." />}
          {directory.status === "current" && directory.cities.length === 0 && <OperatorAlert type="info"
            title="لا توجد مدن خدمة نشطة حاليًا." />}
          <details>
            <summary>قراءة مدينة معروفة أو مراجعة سجل تاريخي</summary>
            <input className="op-input" aria-label="معرّف مدينة قبول المتاجر" value={city} maxLength={64}
              disabled={locked} onChange={event => { if (!locked && !active.current) { setCity(event.target.value); resetScope(); } }} />
          </details>
          <fieldset className="op-radio-group">
            <legend className="op-field__label">طريقة العمل</legend>
            {([["MARKETPLACE", "داخل سوق بثواني"], ["DIRECT", "متجر مباشر"]] as const).map(([val, label]) => (
              <label key={val} className="op-check">
                <input type="radio" name="store-reg-relation" value={val} checked={relation === val} disabled={locked}
                  onChange={() => {
                    if (locked || active.current || !isStoreRelation(val)) return;
                    setRelation(val);
                    resetScope();
                    if (isPublicId(city)) void refresh(city, val);
                  }} />
                <span>{label}</span>
              </label>
            ))}
          </fieldset>
          <div className="op-row">
            <OperatorButton type="submit" disabled={!recoveryReady || !validCity || busy || overviewBusy} loading={busy}>قراءة السياسة من DSH</OperatorButton>
            <OperatorButton disabled={!isPublicId(city) || locked} loading={overviewBusy} onClick={() => void checkBothModels()}>
              عرض حالة قبول المباشر والسوق معًا
            </OperatorButton>
          </div>
        </form>
        {overview && (
          <section aria-label="حالة قبول النموذجين لدى DSH" style={{
            display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
            gap: 10, marginBlockStart: 12,
          }}>
            {(["DIRECT", "MARKETPLACE"] as const).map(model => {
              const entry = overview[model];
              return (
                <OperatorCard size="small" key={model} title={model === "DIRECT" ? "المباشر" : "سوق بثواني"}>
                  {entry.status === "unavailable" ? (
                    <span className="op-text-danger">تعذرت القراءة؛ الإتاحة غير مؤكدة.</span>
                  ) : entry.policy.version === 0 ? (
                    <span>غير مُهيأ؛ التسجيل غير متاح.</span>
                  ) : (
                    <>
                      <p>{entry.policy.enabled ? "التسجيل متاح" : "التسجيل مغلق"}</p>
                      <span className="op-text-secondary">
                        السياسة {entry.policy.version} — الشروط {entry.policy.termsVersion}
                      </span>
                    </>
                  )}
                </OperatorCard>
              );
            })}
          </section>
        )}
        {policy && (
          <section aria-label="السياسة الفعلية لدى DSH" style={{ marginBlockStart: 14 }}>
            <p>
              المدينة: {policy.cityId} — النموذج: {policy.relation === "DIRECT" ? "المباشر" : "السوق"} —
              الإصدار: <strong>{policy.version}</strong> —
              الحالة: {policy.enabled ? "قبول التسجيل متاح" : "قبول التسجيل مغلق"}
            </p>
            {policy.version > 0 ? (
              <>
                <p>إصدار الشروط: {policy.termsVersion}</p>
                <p style={{ whiteSpace: "pre-wrap" }}>{policy.termsText}</p>
                <p>آخر تعديل: {policy.changedByActor} — {policy.updatedAt}</p>
                <p>سبب التعديل: {policy.changeReason}</p>
              </>
            ) : (
              <p>لا توجد سياسة مسجلة لهذا النموذج في المدينة؛ التسجيل غير متاح حتى اعتماد السياسة.</p>
            )}
          </section>
        )}
      </OperatorCard>
      <OperatorCard title="سجل قرارات قبول المتاجر — DSH">
        <div className="op-stack">
          <p>
            سجل قراءة فقط للتغييرات المحفوظة في DSH. لا تُختلق إصدارات أقدم من بدء سجل الأوامر
            غير القابل للتعديل، ولا يغيّر العرض الحقوق أو تسجيل المتاجر.
          </p>
          <div>
            <OperatorButton disabled={!validCity || locked} loading={historyBusy}
              onClick={() => void viewHistory(false)}>
              عرض سجل هذا النموذج والمدينة
            </OperatorButton>
          </div>
          {history && (
            <section aria-label="سجل سياسات التسجيل" className="op-stack">
              {history.entries.length === 0 ? (
                <p>لا توجد أوامر تغيير محفوظة لهذا النموذج.</p>
              ) : history.entries.map(entry => (
                <OperatorCard key={entry.version} size="small">
                  <strong>الإصدار {entry.version} — {entry.enabled ? "السماح بالتسجيل" : "إغلاق التسجيل"}</strong>
                  <p style={{ marginBlockEnd: 0 }}>الشروط: {entry.termsVersion} — المشغّل: {entry.changedByActor}</p>
                  <p style={{ marginBlockEnd: 0 }}>السبب: {entry.changeReason}</p>
                  <span className="op-text-secondary">التاريخ: {entry.updatedAt}</span>
                </OperatorCard>
              ))}
              {history.nextBeforeVersion && (
                <div>
                  <OperatorButton disabled={locked} loading={historyBusy}
                    onClick={() => void viewHistory(true)}>
                    عرض الإصدارات الأقدم
                  </OperatorButton>
                </div>
              )}
            </section>
          )}
          {historyError && <OperatorAlert type="error" title={historyError} />}
        </div>
      </OperatorCard>
      <OperatorCard title="تحديث سياسة التسجيل">
        <div className="op-stack">
          {!pending && needsRead && <p className="op-text-secondary" role="status">
            {busy ? "جارٍ قراءة السياسة الحالية من DSH…" : !validCity ? "اختر المدينة وطريقة العمل لإتاحة تحرير السياسة." :
              "لا يمكن تعديل السياسة قبل قراءة إصدارها الحالي. اضغط قراءة السياسة من DSH لإعادة المحاولة."}
          </p>}
          <OperatorAlert type="info"
            title="نطاق أثر القرار"
            description="يسري القرار على تسجيل المتاجر الجديدة في المدينة وطريقة العمل المحددتين فقط. لا يغير النشر الحالي أو شروط الاتفاقيات القائمة أو الطلبات السابقة." />
          <form onSubmit={event => { event.preventDefault(); void save(); }} className="op-stack">
            <label className="op-check">
              <input type="checkbox" checked={enabled} disabled={!canChange || locked || needsRead || !policy} onChange={event => {
                setEnabled(event.target.checked);
                setReviewed(false);
              }} />
              <span>السماح بإنشاء متاجر جديدة لهذه المدينة وطريقة العمل فقط</span>
            </label>
            <div className="op-field">
              <label className="op-field__label" htmlFor="store-reg-terms-version">إصدار الشروط القانونية المعتمد</label>
              <input id="store-reg-terms-version" className="op-input" aria-label="إصدار شروط قبول المتاجر" value={termsVersion} maxLength={80}
                disabled={!canChange || locked || needsRead} onChange={event => {
                  setTermsVersion(event.target.value);
                  setReviewed(false);
                }}
                placeholder="مثال: merchant-terms-v1" />
            </div>
            <div className="op-field">
              <label className="op-field__label" htmlFor="store-reg-terms-text">نص الشروط الذي سيقرأه التاجر قبل الموافقة</label>
              <textarea id="store-reg-terms-text" className="op-textarea" aria-label="نص شروط تسجيل المتجر" value={termsText} rows={5}
                maxLength={4000} disabled={!canChange || locked || needsRead}
                onChange={event => {
                  setTermsText(event.target.value);
                  setReviewed(false);
                }} />
            </div>
            <div className="op-field">
              <label className="op-field__label" htmlFor="store-reg-reason">سبب القرار (سجل تدقيق DSH)</label>
              <textarea id="store-reg-reason" className="op-textarea" aria-label="سبب قرار قبول المتاجر" value={reason} maxLength={300}
                rows={2} disabled={!canChange || locked || needsRead}
                onChange={event => setReason(event.target.value)} />
            </div>
            {enabled && (
              <label className="op-check">
                <input type="checkbox" checked={reviewed} disabled={!canChange || locked || needsRead} onChange={event => setReviewed(event.target.checked)} />
                <span>أؤكد مراجعة الشروط والمدينة وطريقة العمل قبل السماح بانضمام متاجر جديدة.</span>
              </label>
            )}
            <div className="op-row">
              <OperatorButton variant="primary" type="submit" loading={busy}
                disabled={!canChange || !recoveryReady || busy || (!pending && !canWrite)}>
                {pending ? "إعادة العملية نفسها دون تكرار" : "حفظ سياسة قبول المتاجر في DSH"}
              </OperatorButton>
              {pending && <OperatorButton disabled={busy} onClick={() => void refresh()}>التحقق من نتيجة العملية لدى DSH</OperatorButton>}
            </div>
            {pending && (
              <p>
                معرّف العملية المحفوظ: <code>{pending.operationId}</code>. لا يتم إنشاء معرّف جديد حتى تتضح نتيجتها.
              </p>
            )}
          </form>
        </div>
      </OperatorCard>
      {message && <OperatorAlert type="success" title={message} />}
      {error && <OperatorAlert type="error" title={error} />}
    </main>
  );
}
