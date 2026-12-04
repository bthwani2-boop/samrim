"use client";

import { Button, Input } from "antd";
import { useState } from "react";

import { isIdentityCredential } from "@bthwani/identity";
import { parseInitialOperatorOptions, requestOperatorPasskey, classifyPasskeyReceipt } from "./operator-passkey-validation";

export default function OperatorBootstrapForm({ mode = "initial" }: Readonly<{ mode?: "initial" | "recovery" }>) {
  const [proof,setProof]=useState("");
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState("");
  const [enrollment, setEnrollment] = useState<"ready" | "confirmed" | "unconfirmed">("ready");

  async function enroll() {
    if (busy || enrollment !== "ready") return;
    setBusy(true);
    setMessage("");
    let finishDispatched = false;
    try {
      if (!isIdentityCredential(proof)) throw new Error("رمز التهيئة المحلي غير صالح.");
      if (!window.isSecureContext || !navigator.credentials ||
          typeof PublicKeyCredential==="undefined" ||
          typeof PublicKeyCredential.parseCreationOptionsFromJSON !== "function") {
        throw new Error("Windows Hello / WebAuthn غير متاح في هذا المتصفح.");
      }
      const reply = await requestOperatorPasskey(mode === "recovery" ? "recovery/options" : "bootstrap/options", {proof});
      const body = reply.status === 200 ? parseInitialOperatorOptions(reply.document) : null;
      if (!body) throw new Error(mode==="recovery"
        ? "تعذّر بدء الاستعادة. يجب أن يصدر رمز استعادة لحسابك الأصلي بعد التحقق من ملكيته."
        : "تعذّر بدء تهيئة المالك الأول. تحقق من التفويض والبيئة المعزولة.");
      const publicKey = PublicKeyCredential.parseCreationOptionsFromJSON(body.options.publicKey);
      const credential=await navigator.credentials.create({publicKey});
      if (!(credential instanceof PublicKeyCredential) ||
          typeof credential.toJSON!=="function") {
        throw new Error("لم يتم إنشاء اعتماد Windows Hello معتمد.");
      }
      const finishBody = { proof, ceremonyId: body.ceremonyId, credential: credential.toJSON() };
      finishDispatched = true;
      const done = await requestOperatorPasskey(mode === "recovery" ? "recovery" : "bootstrap", finishBody);
      const receipt = classifyPasskeyReceipt(done, mode === "recovery" ? "recovered" : "registered");
      if (receipt === "rejected") {
        finishDispatched = false;
        throw new Error("رُفض طلب تسجيل المفتاح. تحقّق من الرمز أو جرّب الدخول إذا كنت قد سجّلت المفتاح سابقًا.");
      }
      if (receipt !== "confirmed") throw new Error("لم يصل تأكيد Identity.");
      setProof("");
      setEnrollment("confirmed");
      setMessage(mode==="recovery"
        ? "سُجل مفتاح مرور جديد لحساب المشغّل القائم. سجّل الدخول به للتحقق من الجلسة وصلاحيات Identity."
        : "سُجل مفتاح المرور في بيئة الاختبار. سجّل الدخول بالمفتاح نفسه للتحقق من الجلسة والصلاحيات.");
    } catch(error) {
      if (finishDispatched) {
        setProof("");
        setEnrollment("unconfirmed");
        setMessage("لم يصل تأكيد التسجيل. قد تكون Identity حفظت المفتاح. جرّب الدخول بالمفتاح نفسه ثم راجع مسؤول التهيئة إذا تعذّر الدخول.");
        return;
      }
      setMessage(error instanceof DOMException && error.name==="NotAllowedError"
        ? "أُلغيت نافذة Windows Hello أو لم يكتمل التحقق."
        : error instanceof Error?error.message:"تعذر تسجيل المفتاح.");
    } finally {
      setBusy(false);
    }
  }

  const titleId = mode === "recovery" ? "operator-passkey-recovery-title" : "operator-root-bootstrap-title";
  const proofId = mode === "recovery" ? "operator-recovery-proof" : "operator-bootstrap-proof";
  return (
    <section aria-labelledby={titleId}>
      <h2 id={titleId}>{mode === "recovery"
        ? "استعادة مفتاح مرور المشغّل" : "تسجيل مفتاح المالك الأول — بيئة اختبار معزولة"}</h2>
      <p>{mode === "recovery"
        ? "تتطلب الاستعادة رمزًا مستقلًا من Identity بعد التحقق من ملكية الحساب الأصلي. رمز تهيئة المالك الأول الاختباري لا يصلح."
        : "تتطلب هذه الخطوة رمز تهيئة قصير الصلاحية صادرًا من Identity عبر إجراء إداري محلي معتمد. لا تدخل رمز تهيئة الإنتاج هنا."}</p>
      <label htmlFor={proofId}>{mode === "recovery" ? "رمز الاستعادة المعتمد" : "رمز التهيئة المحلي"}</label>
      <Input.Password id={proofId} value={proof} onChange={event=>setProof(event.target.value)}
        autoComplete="off" maxLength={43} disabled={busy || enrollment !== "ready"} />
      <Button type="primary" loading={busy} disabled={busy || enrollment !== "ready" || !isIdentityCredential(proof)}
        htmlType="button" onClick={enroll}>
        {mode === "recovery" ? "تسجيل مفتاح جديد عبر Windows Hello" : "تسجيل مفتاح المرور عبر Windows Hello"}
      </Button>
      {message && <p role="status">{message}</p>}
      {enrollment === "unconfirmed" && <a href="#operator-passkey-sign-in">الانتقال إلى تسجيل الدخول</a>}
    </section>
  );
}
