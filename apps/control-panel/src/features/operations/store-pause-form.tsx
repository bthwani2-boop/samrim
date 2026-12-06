"use client";

import { createBrowserStoreAvailability, deriveStorePauseChange, dshDevelopmentBrowserOrigin, type StoreOperationalAvailability, type StoreOperationalChange, storePauseActive, validStoreOperationalChange } from "@bthwani/dsh";
import { createHttpDeadline } from "@bthwani/http-json";
import type { BrowserIdentitySession } from "@bthwani/identity";
import { identityDevelopmentBrowserOrigin } from "@bthwani/identity";
import { Alert, Button, Form, Input, Space } from "antd";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { dshCommandRefusal } from "../command-recovery/dsh-command-refusal";
import { storePauseRecovery } from "./store-pause-recovery";

type Props = Readonly<{ snapshot: StoreOperationalAvailability; session: BrowserIdentitySession }>;

export default function StorePauseForm({ snapshot, session }: Props) {
  const [minutes, setMinutes] = useState("");
  const [reason, setReason] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [reviewRequired, setReviewRequired] = useState(false);
  const [pending, setPending] = useState<StoreOperationalChange | null>(null);
  const [recoveryReady, setRecoveryReady] = useState(false);
  const request = useRef<AbortController | null>(null);
  const recovery = useMemo(() => storePauseRecovery(session.actorId, snapshot.storeId), [session.actorId, snapshot.storeId]);

  useLayoutEffect(() => {
    setRecoveryReady(false);
    try {
      const restored = recovery.read(window.sessionStorage);
      setPending(restored);
      if (restored) setNotice("تم استرداد الأمر السابق. تحقق من العملية نفسها قبل أي تغيير جديد.");
      setRecoveryReady(true);
    } catch {
      setNotice("تعذر استعادة الأمر المحفوظ. لم يُسمح بإرسال أمر جديد.");
    }
    return () => { request.current?.abort(); request.current = null; };
  }, [recovery]);

  // Bind the action to the displayed owner revision; a changed local pause
  // state requires explicit review, never a reversed or expired command.
  const [paused] = useState(() => storePauseActive(snapshot.pausedUntil, Date.now()));
  const stalePause = pending === null && (paused === null || storePauseActive(snapshot.pausedUntil, Date.now()) !== paused);
  function proposal(operationId: string, now: number): StoreOperationalChange | null {
    const pause = deriveStorePauseChange(snapshot.pausedUntil, paused, minutes, now);
    if (!pause || snapshot.weekly === null) return null;
    const draft = { operationId, expectedVersion: snapshot.version, weekly: snapshot.weekly,
      preparationMinutes: snapshot.preparationMinutes, ...pause, reason };
    return validStoreOperationalChange(draft) ? draft : null;
  }
  const canSave = recoveryReady && !busy && !reviewRequired && (pending !== null || proposal("availability-draft", Date.now()) !== null);
  const locked = !recoveryReady || busy || pending !== null || reviewRequired || stalePause;

  async function save() {
    if (!canSave || request.current || snapshot.weekly === null) return;
    const recovering = pending !== null;
    let command: StoreOperationalChange;
    try {
      const now = Date.now();
      if (!pending && (paused === null || storePauseActive(snapshot.pausedUntil, now) !== paused)) {
        setReviewRequired(true);
        return;
      }
      const proposed = pending ?? proposal(crypto.randomUUID(), now);
      if (!proposed) return;
      command = recovery.retain(window.sessionStorage, proposed);
    } catch {
      setNotice("تعذر حفظ الأمر الأصلي في جلسة المتصفح. لم يُرسل التغيير.");
      return;
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]);
    const deadline = createHttpDeadline(10000);
    request.current = controller;
    const current = () => request.current === controller && !signal.aborted && deadline.remaining() > 0;
    setPending(command);
    setBusy(true);
    setNotice("");
    try {
      if (!current()) throw new Error("OPERATION_RESULT_UNKNOWN");
      const owner = createBrowserStoreAvailability(identityDevelopmentBrowserOrigin, dshDevelopmentBrowserOrigin, session);
      await owner.save(snapshot.storeId, command, signal);
      if (!current()) throw new Error("OPERATION_RESULT_UNKNOWN");
      // The owner SDK admitted the exact command receipt; the subsequent
      // reload obtains the independent current Store projection.
      recovery.clear(window.sessionStorage, command);
      setPending(null);
      setReviewRequired(true);
      window.location.reload();
    } catch (error) {
      if (request.current !== controller || controller.signal.aborted) return;
      const refusal = current() ? dshCommandRefusal("store-policy", error, signal).status : "unknown";
      if (!recovering && refusal !== "unknown") {
        try { recovery.clear(window.sessionStorage, command); setPending(null); }
        catch { setNotice("تعذر تسوية الأمر المحفوظ. احتفظ بالأمر الأصلي."); return; }
        if (refusal !== "rejected") setReviewRequired(true);
        setNotice(refusal === "rejected" ? "رفض DSH التغيير. تحقق من المدة والسبب وسياسة المدينة."
          : refusal === "conflict" ? "تغير السجل أو سياسته. راجع الحالة الحالية قبل الحفظ."
          : "تعذر حفظ التغيير بصلاحية الجلسة الحالية.");
      } else {
        setNotice("تعذر تأكيد الحفظ. أعد التحقق من العملية نفسها دون تغيير معرفها أو قيمها.");
      }
    } finally {
      if (request.current === controller) {
        request.current = null;
        if (!controller.signal.aborted) setBusy(false);
      }
    }
  }

  return (
    <section aria-labelledby="store-pause-heading">
      <h2 id="store-pause-heading">التدخل التشغيلي</h2>
      {notice ? <Alert type="warning" showIcon title={notice} /> : null}
      {pending && <p role="status">الأمر المعلّق: <bdi>{pending.operationId}</bdi> — {pending.reason}</p>}
      <Form layout="vertical" onFinish={save} style={{ maxWidth: 480 }}>
        {!paused ? (
          <Form.Item label="مدة الإيقاف بالدقائق" htmlFor="store-pause-minutes">
            <Input id="store-pause-minutes" inputMode="numeric" maxLength={6}
              disabled={locked} value={minutes}
              onChange={event => setMinutes(event.target.value)} />
          </Form.Item>
        ) : null}
        <Form.Item label="سبب التدخل" htmlFor="store-pause-reason">
          <Input.TextArea id="store-pause-reason" maxLength={300} value={reason}
            disabled={locked}
            onChange={event => setReason(event.target.value)} />
        </Form.Item>
        <Space wrap>
          <Button type="primary" htmlType="submit" loading={busy} disabled={!canSave}>
            {pending ? "إعادة التحقق من الحفظ" : paused ? "إنهاء الإيقاف المؤقت" : "إيقاف المتجر مؤقتًا"}
          </Button>
          {reviewRequired || stalePause ? <Button onClick={() => window.location.reload()}>إعادة قراءة حالة المتجر</Button> : null}
        </Space>
      </Form>
    </section>
  );
}
