import { type OperatorCaptainStanding as CaptainStanding, captainStandingChangeVersionValid, createBrowserCaptainReview, dshDevelopmentBrowserOrigin, type OperatorCaptainStandingChange } from "@bthwani/dsh";
import type { BrowserIdentitySession } from "@bthwani/identity";
import { identityDevelopmentBrowserOrigin } from "@bthwani/identity";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { OperatorAlert, OperatorButton, OperatorCard, OperatorConfirmDialog } from "../../components/operator-ui";
import { dshCommandLifetime } from "../command-recovery/dsh-command-settlement";
import { captainStandingRecovery, captainStatusLabels, submitCaptainStanding } from "./captain-standing-browser";

type ReviewTarget = "APPROVED" | "SUSPENDED" | "REVOKED";
type ReviewDraft = { target: ReviewTarget; reason: string };

function reviewTargets(standing: CaptainStanding): ReviewTarget[] {
  if (standing.status === "REVOKED") return [];
  const targets: ReviewTarget[] = standing.status === "APPROVED"
    ? ["SUSPENDED", "REVOKED"] : ["APPROVED", "REVOKED"];
  return targets.filter(target => captainStandingChangeVersionValid(target, standing.version));
}

export default function CaptainStandingDetail({ actorId, session }: Readonly<{ actorId: string; session: BrowserIdentitySession }>) {
  const [standing, setStanding] = useState<CaptainStanding | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [draft, setDraft] = useState<ReviewDraft>({ target: "APPROVED", reason: "" });
  const { target, reason } = draft;
  const [submitting, setSubmitting] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [writeError, setWriteError] = useState("");
  const [writeBlocked, setWriteBlocked] = useState(false);
  const request = useRef<AbortController | null>(null);
  const writeRequest = useRef<AbortController | null>(null);
  const [pending, setPending] = useState<OperatorCaptainStandingChange | null>(null);
  const recovery = useMemo(() => captainStandingRecovery(session.actorId, actorId), [session.actorId, actorId]);
  const submittingRef = useRef(false);
  const activeStanding = useRef<CaptainStanding | null>(null);
  const activeDraft = useRef(draft);
  const mounted = useRef(false);
  const replaceDraft = useCallback((next: ReviewDraft) => {
    activeDraft.current = next;
    setDraft(next);
  }, []);
  const blockWrite = useCallback(() => {
    activeStanding.current = null;
    setStanding(null);
    setWriteBlocked(true);
  }, []);

  const load = useCallback(async () => {
    if (!mounted.current || submittingRef.current) return;
    const previous = activeStanding.current;
    activeStanding.current = null;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setError("");
    setStanding(null);
    try {
      const restored = recovery.read(window.sessionStorage);
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
      const { value } = await createBrowserCaptainReview(identityDevelopmentBrowserOrigin, dshDevelopmentBrowserOrigin, session).detail(signal, actorId);
      if (!signal.aborted && request.current === controller && mounted.current) {
        setPending(restored);
        setWriteBlocked(false);
        activeStanding.current = value;
        setStanding(value);
        replaceDraft(previous?.actorId === value.actorId && previous.version === value.version && previous.status === value.status
          ? { ...activeDraft.current }
          : { target: reviewTargets(value)[0] ?? "REVOKED", reason: "" });
      }
    } catch (reason) {
      if (!controller.signal.aborted) {
        setError(reason instanceof Error ? reason.message : "تعذّرت قراءة التفاصيل.");
      }
    } finally {
      if (!controller.signal.aborted) setLoading(false);
      if (request.current === controller) request.current = null;
    }
  }, [actorId, session, replaceDraft, recovery]);

  useEffect(() => {
    mounted.current = true;
    void load();
    const onReturn = () => {
      if (document.visibilityState === "visible" && !submittingRef.current) void load();
    };
    document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("focus", onReturn);
    return () => {
      document.removeEventListener("visibilitychange", onReturn);
      window.removeEventListener("focus", onReturn);
      mounted.current = false;
      activeStanding.current = null;
      request.current?.abort();
      writeRequest.current?.abort();
    };
  }, [load]);

  const updateStanding = useCallback(async (replay = false) => {
    if (!mounted.current || !standing || activeStanding.current !== standing || activeDraft.current !== draft ||
      submittingRef.current || submitting || writeBlocked || replay !== (pending !== null) ||
      (!replay && (!reviewTargets(standing).includes(target) || !reason.trim() || reason.trim().length > 300))) return;
    let command: OperatorCaptainStandingChange;
    try {
      command = recovery.retain(window.sessionStorage, pending ?? {
        status: target, expectedVersion: standing.version, operationId: crypto.randomUUID(), reason: reason.trim(),
      });
    } catch {
      blockWrite();
      setWriteError("تعذر تأكيد سجل العملية. لم يتم إرسال قرار جديد.");
      return;
    }
    setPending(command);
    submittingRef.current = true;
    // A consumed confirmation cannot send a new operation, even after a definite rejection.
    replaceDraft({ ...draft });
    setSubmitting(true);
    setWriteError("");
    const controller = new AbortController();
    writeRequest.current = controller;
    const operationId = command.operationId;
    const lifetime = dshCommandLifetime("captain-standing", session, controller.signal);
    let confirmed = false;
    try {
      lifetime.requireCurrent();
      const result = await submitCaptainStanding(actorId, session, command, lifetime);
      if (!mounted.current || writeRequest.current !== controller || controller.signal.aborted) return;
      lifetime.requireCurrent();
      if (result.status === "confirmed" || (!replay && result.status !== "unknown")) {
        recovery.clear(window.sessionStorage, command);
        setPending(null);
      }
      if (result.status === "denied") {
        activeStanding.current = null;
        setStanding(null);
        setWriteError(result.httpStatus === 401 ? "انتهت جلسة المشغّل؛ سجّل الدخول مجددًا."
          : "تعذّر تأكيد صلاحية جلسة المشغّل لهذه المراجعة. أعد فتح الملف.");
      } else if (result.status === "rejected") {
        setWriteError("الطلب غير صالح؛ تحقق من السبب والحالة.");
      } else if (result.status === "conflict") {
        blockWrite();
        setWriteError("تغيرت الحالة أثناء المراجعة؛ حدّث الملف قبل أي قرار آخر.");
      } else if (result.status === "confirmed") {
        confirmed = true;
        activeStanding.current = null;
        replaceDraft({ target: reviewTargets(result.standing)[0] ?? "REVOKED", reason: "" });
      } else {
        blockWrite();
        setWriteError(`نتيجة العملية غير مؤكدة (المعرف: ${operationId}). افحص حالة DSH قبل أي إجراء آخر.`);
      }
    } catch {
      if (!mounted.current || writeRequest.current !== controller || controller.signal.aborted) return;
      blockWrite();
      setWriteError(`نتيجة العملية غير مؤكدة (المعرف: ${operationId}). افحص حالة DSH قبل أي إجراء آخر.`);
    } finally {
      if (writeRequest.current === controller) {
        writeRequest.current = null;
        submittingRef.current = false;
        if (mounted.current && !controller.signal.aborted) {
          setSubmitting(false);
          if (confirmed) void load();
        }
      }
      controller.abort();
    }
  }, [actorId, blockWrite, draft, load, session, reason, replaceDraft, standing, submitting, target, writeBlocked, pending, recovery]);

  return (
    <main style={{ padding: 24, maxWidth: 900, marginInline: "auto" }} aria-labelledby="captain-detail-heading">
      <div className="op-row" style={{ marginBottom: 16 }}>
        <Link to="/captains">العودة إلى قائمة الكباتن</Link>
      </div>
      <h2 id="captain-detail-heading">ملف الكابتن</h2>
      <p>حالة الكابتن تُقرأ وتُراجع لدى DSH. قرارات المراجعة تسجل سببًا وإصدارًا، ولا تمنح دور Identity تلقائيًا.</p>
      {loading && <p role="status">جارٍ قراءة الحالة…</p>}
      {error && <OperatorAlert type="error" title={error} />}
      {writeError && <div style={{ marginBottom: 16 }}><OperatorAlert type="error" title={writeError} /></div>}
      {(error || writeBlocked) && <OperatorButton onClick={() => { if (!submittingRef.current) void load(); }}
        disabled={loading || submitting} style={{ marginBottom: 16 }}>
        {writeBlocked ? "التحقق من الحالة لدى DSH" : "إعادة المحاولة"}
      </OperatorButton>}
      {standing && (
        <OperatorCard title="الحالة التشغيلية">
          <p>معرّف الكابتن: <bdi dir="ltr">{standing.actorId}</bdi></p>
          <p>الحالة: {captainStatusLabels[standing.status]}</p>
          <p>الإصدار الحالي: {standing.version}</p>
          {pending ? (
            <div className="op-stack">
              <p className="op-text-danger">القرار السابق غير مؤكد. أعد إرسال العملية الأصلية للتحقق من نتيجتها.</p>
              <p>{pending.operationId} — {captainStatusLabels[pending.status]} — {pending.reason}</p>
              <div>
                <OperatorButton data-testid="captain-standing-replay" disabled={loading || submitting || writeBlocked}
                  onClick={() => { void updateStanding(true); }}>استرداد القرار السابق</OperatorButton>
              </div>
            </div>
          ) : standing.status !== "REVOKED" && (
            <div className="op-stack" style={{ width: "100%", maxWidth: 460 }}>
              <strong>مراجعة الحالة التشغيلية</strong>
              <select className="op-select" aria-label="قرار المراجعة" value={target} disabled={loading || submitting || writeBlocked}
                onChange={event => {
                  const value = event.target.value as ReviewTarget;
                  if (activeStanding.current === standing && !submittingRef.current && !writeBlocked && !pending) {
                    replaceDraft({ ...activeDraft.current, target: value });
                  }
                }}>
                {[
                  ...(standing.status !== "APPROVED" ? [{
                    value: "APPROVED", label: standing.status === "SUSPENDED" ? "رفع الإيقاف" : "اعتماد",
                  }] : []),
                  ...(standing.status === "APPROVED" ? [{ value: "SUSPENDED", label: "إيقاف" }] : []),
                  { value: "REVOKED", label: "إلغاء نهائي" },
                ].filter(option => reviewTargets(standing).includes(option.value as ReviewTarget))
                  .map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
              <textarea className="op-textarea" aria-label="سبب القرار" placeholder="سبب القرار (إلزامي للتدقيق)"
                maxLength={300} rows={3} value={reason} disabled={loading || submitting || writeBlocked}
                onChange={event => {
                  if (activeStanding.current === standing && !submittingRef.current && !writeBlocked && !pending) {
                    replaceDraft({ ...activeDraft.current, reason: event.target.value });
                  }
                }} />
              <span className="op-text-secondary">{reason.length} / 300</span>
              <div>
                <OperatorButton variant="primary" loading={submitting} disabled={loading || submitting || writeBlocked ||
                  reason.trim().length === 0 || reason.trim().length > 300 || !reviewTargets(standing).includes(target)}
                  onClick={() => setConfirmOpen(true)}>
                  تطبيق القرار
                </OperatorButton>
              </div>
              <OperatorConfirmDialog
                open={confirmOpen}
                title="تأكيد قرار الكابتن"
                description="سيُسجل القرار لدى DSH مع المعرّف والإصدار الحالي."
                okText="تأكيد"
                cancelText="تراجع"
                loading={submitting}
                onCancel={() => setConfirmOpen(false)}
                onConfirm={() => { setConfirmOpen(false); void updateStanding(); }}
              />
              {writeBlocked && <p className="op-text-danger">توقفت إجراءات التغيير حتى التحقق من الحالة الأخيرة. أعد فتح الملف بعد المراجعة.</p>}
            </div>
          )}
        </OperatorCard>
      )}
    </main>
  );
}
