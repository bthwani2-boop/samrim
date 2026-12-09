import { createHttpDeadline } from "@bthwani/http-json";
import { type BrowserIdentitySession, canChangeOperatorPermissionRevision, IdentityClientError, type IdentityOperatorPermission, identityOperatorPermissions, normalizeOperatorPermissionReason, type OperatorPermissionRevision } from "@bthwani/identity";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { OperatorAlert, OperatorButton } from "../../components/operator-ui";
import { operatorIdentity } from "../session/operator-browser-session.ts";
import { operatorPermissionLabels } from "./operator-permission-labels";
import { operatorPermissionRecovery, type PermissionAttempt } from "./operator-permission-recovery";

const choices = identityOperatorPermissions.map(value => ({ value, label: operatorPermissionLabels[value] }));
const unconfirmed = "تعذّر تأكيد الحفظ. أعد التحقق من الطلب نفسه قبل إجراء تعديل جديد.";
const denied = "تعذّر إكمال التغيير. أعد قراءة الصلاحيات بجلسة المشغّل الأساسية.";

export default function OperatorPermissionForm({ actorId, originalActorId, permissions, session }: Readonly<{
  session: BrowserIdentitySession;
  actorId: string;
  originalActorId: string;
  permissions: readonly OperatorPermissionRevision[];
}>) {
  const [permission, setPermission] = useState<IdentityOperatorPermission>("operations");
  const [reason, setReason] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [reviewRequired, setReviewRequired] = useState(false);
  const [pending, setPending] = useState<PermissionAttempt | null>(null);
  const [recoveryReady, setRecoveryReady] = useState(false);
  const request = useRef<AbortController | null>(null);
  const recovery = useMemo(() => operatorPermissionRecovery(originalActorId, actorId), [originalActorId, actorId]);

  useLayoutEffect(() => {
    setRecoveryReady(false);
    setPending(null);
    setReviewRequired(false);
    try {
      const restored = recovery.read(window.sessionStorage);
      if (restored) {
        setPending(restored);
        setPermission(restored.permission);
        setReason(restored.reason);
        setNotice(unconfirmed);
      }
      setRecoveryReady(true);
    } catch { setNotice(unconfirmed); }
    return () => { request.current?.abort(); request.current = null; };
  }, [recovery]);

  const revision = permissions.find(item => item.permission === permission);
  const nextState = revision?.state === "ACTIVE" ? "REVOKED" : "ACTIVE";
  const cleanReason = normalizeOperatorPermissionReason(reason);
  const revisionAvailable = canChangeOperatorPermissionRevision(nextState, revision?.version ?? 0);
  const canSave = recoveryReady && !busy && !reviewRequired && Boolean(pending || (revisionAvailable && cleanReason !== undefined));

  async function save() {
    if (!canSave || request.current) return;
    if (session.actorId !== originalActorId) return;
    const recovering = pending !== null;
    const proposed = pending ?? (cleanReason === undefined ? null : {
      permission,
      state: nextState,
      expectedVersion: revision?.version ?? 0,
      operationId: crypto.randomUUID(),
      reason: cleanReason,
    });
    if (!proposed) return;
    let command: PermissionAttempt;
    try {
      command = recovery.retain(window.sessionStorage, proposed);
    } catch {
      setRecoveryReady(false);
      setNotice(unconfirmed);
      return;
    }
    const controller = new AbortController();
    request.current = controller;
    setPending(command);
    setBusy(true);
    setNotice("");
    const deadline = createHttpDeadline(12000);
    const lifetime = AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]);
    try {
      let outcome: "confirmed" | "invalid" | "denied" | "conflict" | "unknown" = "unknown";
      try {
        if (lifetime.aborted || deadline.remaining() <= 0) throw new Error("OPERATION_RESULT_UNKNOWN");
        if (session.actorId !== originalActorId) throw new IdentityClientError(403, "FORBIDDEN");
        const { permission, ...input } = command;
        await operatorIdentity.changeOperatorPermission(lifetime, session, actorId, permission, input);
        outcome = "confirmed";
      } catch (error) {
        if (error instanceof IdentityClientError) {
          if (error.status === 400 && error.code === "INVALID_REQUEST") outcome = "invalid";
          else if ([401,403,404].includes(error.status)) outcome = "denied";
          else if (error.status === 409 && error.code === "CONFLICT") outcome = "conflict";
        }
      }
      if (controller.signal.aborted || request.current !== controller) return;
      if (lifetime.aborted || deadline.remaining() <= 0) {
        setNotice(unconfirmed);
      } else if (outcome === "confirmed") {
        recovery.clear(window.sessionStorage, command);
        setPending(null);
        setReviewRequired(true);
        window.location.reload();
      } else if (!recovering && outcome === "invalid") {
        recovery.clear(window.sessionStorage, command);
        setPending(null);
        setNotice("رُفض الطلب. تحقّق من سبب التغيير وأعد المحاولة.");
      } else if (!recovering && (outcome === "denied" || outcome === "conflict")) {
        recovery.clear(window.sessionStorage, command);
        setPending(null);
        setReviewRequired(true);
        setNotice(outcome === "conflict"
          ? "تغيّر إصدار الصلاحية. أعد قراءتها قبل إرسال طلب جديد."
          : denied);
      } else {
        setNotice(unconfirmed);
      }
    } catch {
      if (!controller.signal.aborted) setNotice(unconfirmed);
    } finally {
      if (request.current === controller) {
        request.current = null;
        if (!controller.signal.aborted) setBusy(false);
      }
    }
  }

  return (
    <section aria-labelledby="operator-permission-change-heading">
      <h2 id="operator-permission-change-heading">تغيير صلاحية</h2>
      <p>بعد اعتماد التغيير، يحتاج المشغّل المستهدف إلى تسجيل الدخول مجددًا.</p>
      {notice && <OperatorAlert type="warning" title={notice} />}
      {!revisionAvailable && !pending && <OperatorAlert type="warning" title="بلغت الصلاحية حد إصدارها. لا يمكن منحها مجددًا عبر هذا العقد." />}
      <form onSubmit={event => { event.preventDefault(); void save(); }} style={{ maxWidth: 480 }}>
        <div className="op-field">
          <label className="op-field__label" htmlFor="operator-permission-change-scope">الصلاحية</label>
          <select id="operator-permission-change-scope" className="op-select" value={permission}
            onChange={event => setPermission(event.target.value as IdentityOperatorPermission)}
            disabled={!recoveryReady || busy || Boolean(pending || reviewRequired)}>
            {choices.map(choice => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
          </select>
        </div>
        <div className="op-field">
          <label className="op-field__label" htmlFor="operator-permission-change-reason">سبب التغيير</label>
          <input id="operator-permission-change-reason" className="op-input" value={reason} maxLength={1000}
            onChange={event => setReason(event.target.value)} disabled={!recoveryReady || busy || Boolean(pending || reviewRequired)} />
          <span className="op-text-secondary">من 10 إلى 500 حرف، دون أسطر جديدة أو محارف غير صالحة.</span>
        </div>
        {reviewRequired ? <OperatorButton onClick={() => window.location.reload()}>إعادة قراءة الصلاحيات</OperatorButton> : (
          <OperatorButton variant="primary" type="submit" loading={busy} disabled={!canSave} danger={nextState === "REVOKED"}>
            {pending ? "التحقق من الطلب نفسه" : nextState === "ACTIVE" ? "منح الصلاحية" : "إلغاء الصلاحية"}
          </OperatorButton>
        )}
      </form>
    </section>
  );
}
