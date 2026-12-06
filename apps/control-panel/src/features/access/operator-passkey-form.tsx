"use client";


import { IdentityClientError } from "@bthwani/identity";
import { Alert, Button } from "antd";
import { useRef, useState } from "react";
import { notifyOperatorSessionChanged, operatorIdentity, readOperatorBrowserAccess } from "../session/operator-browser-session";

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
      await readOperatorBrowserAccess(AbortSignal.timeout(15000));
      // The next document independently obtains Identity access evidence.
      window.location.replace("/");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "تعذّر تأكيد استعادة الجلسة.");
    } finally {
      recovering.current = false;
      setBusy(false);
    }
  }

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
      const options = await operatorIdentity.beginPasskey(AbortSignal.timeout(15000));
      const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(options.options.publicKey);
      const result = await navigator.credentials.get({ publicKey });
      if (!(result instanceof PublicKeyCredential) ||
          typeof result.toJSON !== "function") {
        throw new TypeError("المصادِق لا يدعم إرسال إثبات WebAuthn المعتمد.");
      }
      const proof = result.toJSON();
      finishDispatched = true;
      try {
        await operatorIdentity.verifyPasskey({ ceremonyId: options.ceremonyId, credential: proof }, AbortSignal.timeout(15000));
      } catch (error) {
        if (error instanceof IdentityClientError && ((error.status === 400 && error.code === "INVALID_REQUEST") || (error.status === 401 && error.code === "UNAUTHORIZED") || error.code === "SIGN_OUT_REQUIRED")) finishDispatched = false;
        throw error;
      }
      notifyOperatorSessionChanged();
      window.location.replace("/");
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
