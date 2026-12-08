import type { CityStoreOperationalPolicy, CityStoreOperationalPolicyHistoryPage } from "@bthwani/dsh";
import type { BrowserIdentitySession } from "@bthwani/identity";
import { useLayoutEffect, useRef, useState } from "react";
import { OperatorAlert, OperatorButton, OperatorCard } from "../../components/operator-ui";
import { readCityPolicyHistory } from "./city-policy-command";

export default function CityPolicyHistory({ session, city, current, onDraft }: Readonly<{
  session: BrowserIdentitySession; city: string;
  current: CityStoreOperationalPolicy | null;
  onDraft: ((entry: CityStoreOperationalPolicy) => void) | undefined;
}>) {
  const [page, setPage] = useState<CityStoreOperationalPolicyHistoryPage | null>(null);
  const [cursors, setCursors] = useState<readonly string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const active = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => { active.current?.abort(); active.current = null; }, []);

  async function read(target: readonly string[] = []) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setCursors(target);
    setBusy(true);
    setPage(null);
    setError(false);
    try {
      const result = await readCityPolicyHistory(city, session, target.at(-1), controller.signal);
      if (!controller.signal.aborted && active.current === controller) setPage(result);
    } catch {
      if (!controller.signal.aborted && active.current === controller) setError(true);
    } finally {
      if (active.current === controller) {
        active.current = null;
        setBusy(false);
      }
    }
  }

  const olderCursor = page?.nextBeforeVersion;
  return <OperatorCard title="سجل تغييرات سياسة المدينة">
    <div className="op-stack" style={{ marginBlockEnd: 16 }}>
      <p>سجل DSH غير القابل للتعديل. لا تُعد السياسة التاريخية إتاحة حالية للمتاجر.</p>
      <div className="op-row">
        <OperatorButton disabled={busy} loading={busy} onClick={() => void read()}>قراءة سجل الإصدارات</OperatorButton>
        {cursors.length > 0 && <OperatorButton disabled={busy}
          onClick={() => void read(cursors.slice(0, -1))}>الإصدارات الأحدث</OperatorButton>}
        {olderCursor && <OperatorButton disabled={busy}
          onClick={() => void read([...cursors, olderCursor])}>الإصدارات الأقدم</OperatorButton>}
      </div>
      {error && (
        <div className="op-stack">
          <OperatorAlert type="error" title="تعذرت قراءة السجل من DSH أو لم تعد الصلاحية متاحة." />
          <div><OperatorButton onClick={() => void read(cursors)}>إعادة قراءة الصفحة</OperatorButton></div>
        </div>
      )}
      {page && (page.entries.length === 0 ? <p role="status">لا توجد إصدارات موثقة في هذه الصفحة.</p> :
        <ol aria-label="الإصدارات التاريخية">
          {page.entries.map(entry => <li key={entry.version} style={{ marginBlock: 12 }}>
            <strong>الإصدار {entry.version}</strong>
            <p>الحد الأقصى للإيقاف: {entry.maxPauseSeconds} ثانية — التحضير: {entry.maxPreparationMinutes} دقيقة.</p>
            <p>المشغّل: {entry.changedByActor} — <time dateTime={entry.updatedAt}>{entry.updatedAt}</time></p>
            <p>السبب: {entry.changeReason}</p>
            {current && current.cityId === city && entry.cityId === city && entry.version < current.version && (
              <section aria-label="مقارنة الإصدار التاريخي بالحالي">
                <p>مقارنة مع الإصدار الحالي {current.version} (التاريخي ← الحالي)</p>
                <p>الإيقاف: {entry.maxPauseSeconds} ← {current.maxPauseSeconds} ثانية</p>
                <p>التحضير: {entry.maxPreparationMinutes} ← {current.maxPreparationMinutes} دقيقة</p>
                {onDraft && <OperatorButton size="small" onClick={() => onDraft(entry)}>استخدام القيم كمسودة</OperatorButton>}
              </section>
            )}
          </li>)}
        </ol>)}
    </div>
  </OperatorCard>;
}
