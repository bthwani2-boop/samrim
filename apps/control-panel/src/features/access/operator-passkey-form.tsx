"use client";


import { parsePasskeyOptions } from "@bthwani/identity";
import { Alert, Button } from "antd";
import { useEffect, useRef, useState } from "react";
import { notifyOperatorSessionChanged, readLockedOperatorBrowserSession, withOperatorBrowserSession } from "../session/operator-browser-session";
import { classifyPasskeyReceipt, requestOperatorPasskey } from "./operator-passkey-validation";

export default function OperatorPasskeyForm({ recoveryOnly = false }: Readonly<{ recoveryOnly?: boolean }>) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const recovering = useRef(false);
  const [unconfirmed, setUnconfirmed] = useState(false);

  async function restoreSession() {
    if (recovering.current) return;
    recovering.current = true;
    setBusy(true);
    setMessage("");
    try {
      await withOperatorBrowserSession(readLockedOperatorBrowserSession);
      // Server-rendered entry still checks every current workspace permission.
      window.location.replace("/");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "تعذّر تأكيد استعادة الجلسة.");
    } finally {
      recovering.current = false;
      setBusy(false);
    }
  }

  const automaticRecovery = useRef(false);
  const restore = useRef(restoreSession);
  restore.current = restoreSession;
  useEffect(() => {
    if (recoveryOnly && !automaticRecovery.current) {
      automaticRecovery.current = true;
      void restore.current();
    }
  }, [recoveryOnly]);

  async function signIn() {
    if (busy || unconfirmed) return;
    setBusy(true);
    setMessage("");
    let finishDispatched = false;
    try {
      if (!window.isSecureContext || !navigator.credentials ||
          typeof PublicKeyCredential === "undefined" ||
          typeof PublicKeyCredential.parseRequestOptionsFromJSON !== "function") {
        throw new Error("مفتاح المرور غير متاح في هذا المتصفح أو السياق الآمن.");
      }
      const optionsResponse = await requestOperatorPasskey("options");
      if (optionsResponse.status === 503) {
        throw new Error("خدمة الدخول بمفتاح المرور غير جاهزة في هذه البيئة. لا يمكن تخطي فحص Identity.");
      }
      const options = optionsResponse.status === 200 ? parsePasskeyOptions(optionsResponse.document) : null;
      if (!options) throw new Error("خيارات التحقق غير معتمدة.");
      const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(options.options.publicKey);
      const result = await navigator.credentials.get({ publicKey });
      if (!(result instanceof PublicKeyCredential) ||
          typeof result.toJSON !== "function") {
        throw new TypeError("المصادِق لا يدعم إرسال إثبات WebAuthn المعتمد.");
      }
      const proof = result.toJSON();
      await withOperatorBrowserSession(async () => {
        finishDispatched = true;
        const resultResponse = await requestOperatorPasskey("authentication", { ceremonyId: options.ceremonyId, credential: proof });
        const receipt = classifyPasskeyReceipt(resultResponse, "authenticated");
        if (receipt === "rejected") {
          finishDispatched = false;
          throw new Error("فشل إثبات مفتاح المرور المسجّل للمشغّل.");
        }
        if (receipt !== "confirmed") throw new Error("لم يصل تأكيد Identity.");
        if (!await readLockedOperatorBrowserSession()) {
          throw new Error("الجلسة غير مخوّلة لدور المشغّل.");
        }
        // A new document request resolves the current server-side workspace grants.
        notifyOperatorSessionChanged();
        window.location.replace("/");
      });
    } catch (error) {
      if (finishDispatched) {
        setUnconfirmed(true);
        setMessage("لم يصل تأكيد الدخول. تحقق من الجلسة لدى Identity قبل إعادة المحاولة.");
        return;
      }
      setMessage(error instanceof DOMException && error.name === "NotAllowedError"
        ? "لم يكتمل التحقق بمفتاح المرور. حاول مرة أخرى باستخدام مفتاحك المسجّل."
        : error instanceof Error ? error.message : "تعذر إتمام التحقق.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-label={recoveryOnly ? "استعادة الجلسة" : "دخول المشغّل"} aria-busy={busy}>
      <p>{recoveryOnly
        ? "تحقق من صلاحية جلستك المحفوظة لاستعادة الدخول."
        : "استخدم مفتاح المرور المسجّل لحسابك للوصول إلى مساحات العمل المصرح بها."}</p>
      {message && <Alert showIcon type="error" title={message} />}
      <p>
        <Button id={recoveryOnly ? "operator-session-restore" : "operator-passkey-sign-in"} type="primary" htmlType="button"
          block size="large" loading={busy} disabled={busy} onClick={recoveryOnly || unconfirmed ? restoreSession : signIn}>
          {recoveryOnly || unconfirmed ? "التحقق من الجلسة واستعادتها" : "تسجيل الدخول بمفتاح المرور"}
        </Button>
      </p>
    </section>
  );
}
