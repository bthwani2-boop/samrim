import { captainStandingStatuses, createBrowserCaptainReview, dshDevelopmentBrowserOrigin, type OperatorCaptainStandingPage as Page, type OperatorCaptainStanding as Standing, type CaptainStandingStatus as Status } from "@bthwani/dsh";
import type { BrowserIdentitySession } from "@bthwani/identity";
import { identityDevelopmentBrowserOrigin } from "@bthwani/identity";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { OperatorAlert, OperatorButton, OperatorCard, OperatorTag } from "../../components/operator-ui";
import { captainProfilePath, captainStatusLabels as labels } from "./captain-standing-browser";

const statuses = captainStandingStatuses.map(value => ({ value, label: labels[value] }));

export default function CaptainsWorkspace({ session, title = "الكباتن" }: Readonly<{ session: BrowserIdentitySession; title?: string }>) {
  const routeNavigate = useNavigate();
  const [lookup, setLookup] = useState("");
  const [lookupError, setLookupError] = useState(false);
  const [status, setStatus] = useState<Status>("PENDING");
  const [cursors, setCursors] = useState([""]);
  const cursor = cursors.at(-1) ?? "";
  const [page, setPage] = useState<Page | null>(null);
  const [selected, setSelected] = useState<Standing | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const detailAbort = useRef<AbortController | null>(null);
  const listAbort = useRef<AbortController | null>(null);
  const activePage = useRef<Page | null>(null);

  const invalidate = useCallback(() => {
    listAbort.current?.abort();
    detailAbort.current?.abort();
    activePage.current = null;
    setLoading(true);
    setError("");
    setPage(null);
    setSelected(null);
  }, []);
  const refresh = useCallback(() => {
    invalidate();
    setCursors([""]);
    setRevision(value => value + 1);
  }, [invalidate]);

  useEffect(() => {
    const onReturn = () => {
      if (document.visibilityState === "visible") refresh();
    };
    document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("focus", onReturn);
    return () => {
      document.removeEventListener("visibilitychange", onReturn);
      window.removeEventListener("focus", onReturn);
    };
  }, [refresh]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: refresh revision deliberately refetches the current page.
  useEffect(() => {
    invalidate();
    const controller = new AbortController();
    listAbort.current = controller;
    const owner = createBrowserCaptainReview(identityDevelopmentBrowserOrigin, dshDevelopmentBrowserOrigin, session);
    void Promise.resolve().then(() => owner.list(controller.signal, { status, limit: 20, ...(cursor ? { cursor } : {}) }))
      .then(({ value }) => {
        if (controller.signal.aborted) return;
        activePage.current = value;
        setPage(value);
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "تعذّرت القراءة.");
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
        if (listAbort.current === controller) listAbort.current = null;
      });
    return () => { controller.abort(); detailAbort.current?.abort(); activePage.current = null; };
  }, [status, cursor, revision, invalidate, session]);

  const showDetail = useCallback(async (actorId: string) => {
    if (!page || activePage.current !== page || !page.items.some(item => item.actorId === actorId)) return;
    detailAbort.current?.abort();
    const controller = new AbortController();
    detailAbort.current = controller;
    setSelected(null);
    setError("");
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
      const { value } = await createBrowserCaptainReview(identityDevelopmentBrowserOrigin, dshDevelopmentBrowserOrigin, session).detail(signal, actorId);
      if (!controller.signal.aborted && activePage.current === page) setSelected(value);
    } catch (reason) {
      if (!controller.signal.aborted && activePage.current === page) {
        activePage.current = null;
        setPage(null);
        setError(reason instanceof Error ? reason.message : "تعذّرت قراءة التفاصيل.");
      }
    } finally {
      if (detailAbort.current === controller) detailAbort.current = null;
    }
  }, [page, session]);

  const openProfile = (actorId: string) => {
    const path = captainProfilePath(actorId);
    if (!path) {
      setLookupError(true);
      return;
    }
    // Use the existing authorized detail route, never a client-side roster search.
    void routeNavigate(path);
  };
  const navigate = (next: string[]) => {
    if (!page || activePage.current !== page || next.at(-1) === cursor) return;
    invalidate();
    setCursors(next);
  };

  return (
    <main style={{ width: "100%", minWidth: 0, paddingBlock: 16 }} aria-labelledby="captains-heading">
      <div className="op-row op-row--between" style={{ alignItems: "flex-start", marginBottom: 12 }}>
        <div>
          <h1 id="captains-heading" style={{ marginBlockEnd: 8 }}>{title}</h1>
          <p className="op-text-secondary">مراجعة أهلية الكباتن والانتقال إلى ملفاتهم.</p>
        </div>
        <Link className="op-btn" to="/captains/registrations">تسجيلات الراغبين بالانضمام</Link>
      </div>
      <OperatorCard size="small">
        <div className="op-stack op-stack--lg">
          <div className="op-row" style={{ alignItems: "flex-end", gap: 16 }}>
            <div className="op-stack op-stack--sm" style={{ flex: "2 1 340px", minWidth: 0 }}>
              <span id="captains-status-label">حالة الكابتن</span>
              <fieldset className="op-radio-group" aria-labelledby="captains-status-label">
                {statuses.map(item => (
                  <label key={item.value} className="op-check">
                    <input type="radio" name="captain-status" value={item.value} checked={status === item.value}
                      onChange={() => {
                        if (captainStandingStatuses.includes(item.value)) { setStatus(item.value); refresh(); }
                      }} />
                    <span>{item.label}</span>
                  </label>
                ))}
              </fieldset>
            </div>
            <form onSubmit={event => { event.preventDefault(); openProfile(lookup); }}
              style={{ flex: "2 1 320px", minWidth: 0 }}>
              <div className="op-stack op-stack--sm">
                <label className="op-field__label" htmlFor="captain-lookup">معرّف الكابتن للبحث المباشر</label>
                <div className="op-row">
                  <input id="captain-lookup" className="op-input" dir="ltr" aria-label="معرّف الكابتن للبحث المباشر" value={lookup}
                    maxLength={128} aria-invalid={lookupError}
                    aria-describedby={lookupError ? "captain-lookup-error" : undefined}
                    placeholder="معرّف الكابتن الكامل" style={{ flex: "2 1 240px", minWidth: 0, width: "auto" }}
                    onChange={event => { setLookup(event.target.value); setLookupError(false); }} />
                  <OperatorButton type="submit" disabled={!lookup}>فتح ملف الكابتن</OperatorButton>
                </div>
                {lookupError && <span id="captain-lookup-error" role="alert" className="op-text-danger">أدخل معرّف كابتن صالحًا وكاملًا.</span>}
              </div>
            </form>
          </div>
          {error && (
            <div className="op-stack">
              <OperatorAlert type="error" title={error} />
              <div><OperatorButton onClick={refresh} disabled={loading}>إعادة المحاولة</OperatorButton></div>
            </div>
          )}
          {(loading || (page !== null && !error)) && (
            <section aria-labelledby="captain-registry-title" aria-busy={loading}>
              <div className="op-row op-row--between" style={{ marginBottom: 12 }}>
                <h2 id="captain-registry-title" style={{ margin: 0, fontSize: 18 }}>سجل أهلية الكباتن</h2>
                <span className="op-text-secondary" role="status">{loading ? "جارٍ تحميل السجل…" : `${page?.items.length ?? 0} في هذه الصفحة`}</span>
              </div>
              {!loading && (page?.items.length ?? 0) === 0 ? <p>لا توجد سجلات في هذه الحالة.</p> : (
                <div className="op-table-wrap">
                  <table className="op-table">
                    <thead>
                      <tr>
                        <th scope="col">معرّف الكابتن</th>
                        <th scope="col">الحالة</th>
                        <th scope="col">الإصدار</th>
                        <th scope="col">التفاصيل</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(page?.items ?? []).map(record => {
                        const profile = captainProfilePath(record.actorId);
                        return (
                          <tr key={record.actorId}>
                            <td><bdi dir="ltr" style={{ overflowWrap: "anywhere" }}>{record.actorId}</bdi></td>
                            <td><OperatorTag>{labels[record.status]}</OperatorTag></td>
                            <td>{record.version}</td>
                            <td>
                              <div className="op-row">
                                <OperatorButton size="small" onClick={() => { void showDetail(record.actorId); }}>عرض سريع</OperatorButton>
                                {profile && <Link to={profile}>فتح الملف</Link>}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
              {(cursor || page?.nextCursor) && <div className="op-row" style={{ marginTop: 16 }}>
                {cursor && <OperatorButton disabled={loading} onClick={() => navigate(cursors.slice(0, -1))}>الصفحة السابقة</OperatorButton>}
                {cursors.length > 2 && <OperatorButton disabled={loading} onClick={() => navigate([""])}>الصفحة الأولى</OperatorButton>}
                {page?.nextCursor && !cursors.includes(page.nextCursor) && <OperatorButton disabled={loading}
                  onClick={() => { if (page.nextCursor) navigate([...cursors, page.nextCursor]); }}>الصفحة التالية</OperatorButton>}
              </div>}
            </section>
          )}
          {selected && <OperatorCard size="small" title="الحالة الحالية للكابتن" extra={<OperatorButton size="small" onClick={() => setSelected(null)}>إغلاق</OperatorButton>}>
            <p>المعرّف: <bdi dir="ltr">{selected.actorId}</bdi></p>
            <p>الحالة: {labels[selected.status]}</p>
            <p>الإصدار: {selected.version}</p>
          </OperatorCard>}
        </div>
      </OperatorCard>
    </main>
  );
}
