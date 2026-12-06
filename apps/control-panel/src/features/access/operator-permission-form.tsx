"use client";
import { type BrowserIdentitySession, canChangeOperatorPermissionRevision, IdentityClientError, type IdentityOperatorPermission, identityOperatorPermissions, normalizeOperatorPermissionReason, type OperatorPermissionChange, type OperatorPermissionRevision } from "@bthwani/identity";
import { Alert, Button, Form, Input, Select } from "antd";
import { useEffect, useRef, useState } from "react";
import { operatorIdentity } from "../session/operator-browser-session.ts";
import { operatorPermissionLabels } from "../session/operator-permissions";

const choices = identityOperatorPermissions.map(value => ({ value, label: operatorPermissionLabels[value] }));
const unconfirmed = "تعذّر تأكيد الحفظ. أعد التحقق من الطلب نفسه قبل إجراء تعديل جديد.";
const denied = "تعذّر إكمال التغيير. أعد قراءة الصلاحيات بجلسة المشغّل الأساسية.";

type Attempt = OperatorPermissionChange & { permission: IdentityOperatorPermission };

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
  const [pending, setPending] = useState<Attempt | null>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  const revision = permissions.find(item => item.permission === permission);
  const nextState = revision?.state === "ACTIVE" ? "REVOKED" : "ACTIVE";
  const cleanReason = normalizeOperatorPermissionReason(reason);
  const revisionAvailable = canChangeOperatorPermissionRevision(nextState, revision?.version ?? 0);
  const canSave = !busy && !reviewRequired && Boolean(pending || (revisionAvailable && cleanReason !== undefined));

  async function save() {
    if (!canSave || request.current) return;
    const command = pending ?? (cleanReason === undefined ? null : {
      permission,
      state: nextState,
      expectedVersion: revision?.version ?? 0,
      operationId: crypto.randomUUID(),
      reason: cleanReason,
    });
    if (!command) return;
    const controller = new AbortController();
    request.current = controller;
    setPending(command);
    setBusy(true);
    setNotice("");
    const expiresAt = performance.now() + 12000;
    const lifetime = AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]);
    try {
      let outcome: "confirmed" | "invalid" | "denied" | "conflict" | "unknown" = "unknown";
      try {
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
      if (controller.signal.aborted) return;
      if (lifetime.aborted || performance.now() >= expiresAt) {
        setNotice(unconfirmed);
      } else if (outcome === "confirmed") {
        setReviewRequired(true);
        window.location.reload();
      } else if (!pending && outcome === "invalid") {
        setPending(null);
        setNotice("رُفض الطلب. تحقّق من سبب التغيير وأعد المحاولة.");
      } else if (!pending && (outcome === "denied" || outcome === "conflict")) {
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
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return (
    <section aria-labelledby="operator-permission-change-heading">
      <h2 id="operator-permission-change-heading">تغيير صلاحية</h2>
      <p>بعد اعتماد التغيير، يحتاج المشغّل المستهدف إلى تسجيل الدخول مجددًا.</p>
      {notice && <Alert type="warning" showIcon title={notice} />}
      {!revisionAvailable && !pending && <Alert type="warning" showIcon title="بلغت الصلاحية حد إصدارها. لا يمكن منحها مجددًا عبر هذا العقد." />}
      <Form layout="vertical" onFinish={save} style={{ maxWidth: 480 }}>
        <Form.Item label="الصلاحية" htmlFor="operator-permission-change-scope">
          <Select id="operator-permission-change-scope" options={choices} value={permission}
            onChange={setPermission} disabled={Boolean(pending || reviewRequired)} />
        </Form.Item>
        <Form.Item label="سبب التغيير" htmlFor="operator-permission-change-reason" extra="من 10 إلى 500 حرف، دون أسطر جديدة أو محارف غير صالحة.">
          <Input id="operator-permission-change-reason" value={reason} maxLength={1000}
            onChange={event => setReason(event.target.value)} disabled={Boolean(pending || reviewRequired)} />
        </Form.Item>
        {reviewRequired ? <Button onClick={() => window.location.reload()}>إعادة قراءة الصلاحيات</Button> : (
          <Button type="primary" htmlType="submit" loading={busy} disabled={!canSave} danger={nextState === "REVOKED"}>
            {pending ? "التحقق من الطلب نفسه" : nextState === "ACTIVE" ? "منح الصلاحية" : "إلغاء الصلاحية"}
          </Button>
        )}
      </Form>
    </section>
  );
}
