import { IdentityClientError, isIdentityCredential, isIdentitySessionDenied } from "@bthwani/identity";
import { useEffect, useRef, useState } from "react";
import { OperatorAlert, OperatorButton } from "../../components/operator-ui";
import { visibleWorkspaceEntries } from "../navigation/workspace-registry";
import styles from "../operator-shell/operator-shell.module.css";
import { notifyOperatorSessionChanged, operatorIdentity, readOperatorBrowserAccess } from "../session/operator-browser-session";
import { useOperatorSession } from "../session/operator-session-context";
import { operatorIdentityUnavailableMessage } from "./operator-workspace-gate";

type Enrollment = "initial" | "recovery";
type Ceremony = "signIn" | Enrollment;
type Action = Ceremony | "restore";
type Settlement = { mode: Enrollment; status: "confirmed" | "unconfirmed" };
const emptyProofs = { initial: "", recovery: "" };
const denied = (error: unknown) => isIdentitySessionDenied(error) || error instanceof IdentityClientError &&
  ((error.status === 400 && error.code === "INVALID_REQUEST") || (error.status === 409 && error.code === "SIGN_OUT_REQUIRED"));

/** One document owns all entry ceremonies. A transient owner observation may
 * conceal controls, never discard a pending or unconfirmed settlement. Identity
 * remains the only authority for guest admission and session installation. */
export default function OperatorEntryClient({ signInOnThisAddress, bootstrap, recovery, alternateOrigin }: Readonly<{
  signInOnThisAddress: boolean; bootstrap: boolean; recovery: boolean; alternateOrigin: string | null;
}>) {
  const state = useOperatorSession();
  const allowed = state.status === "verified" && visibleWorkspaceEntries(state.access.grants, state.access.originalOperator).length > 0;
  const [proofs, setProofs] = useState(emptyProofs);
  const [busy, setBusy] = useState<Action | null>(null);
  const [notice, setNotice] = useState<{ mode: Action; text: string } | null>(null);
  const [enrollment, setEnrollment] = useState<Settlement | null>(null);
  const [signInUnknown, setSignInUnknown] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => { active.current?.abort(); }, []);
  useEffect(() => {
    if (allowed) window.location.replace(state.status === "verified" && state.access.grants.length ? "/workspace" : "/access");
  }, [allowed, state]);
  useEffect(() => {
    if (state.status === "verified" || state.status === "invalidated") {
      active.current?.abort();
      setProofs(emptyProofs);
    }
  }, [state.status]);

  async function execute(action: Action) {
    if (active.current || !signInOnThisAddress || (state.status !== "guest" && !(action === "restore" && state.status === "unavailable"))) return;
    if (action !== "restore" && signInUnknown) return;
    if ((action === "initial" || action === "recovery") &&
      (enrollment || !(action === "initial" ? bootstrap : recovery) || !isIdentityCredential(proofs[action]))) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(action);
    setNotice(null);
    const ownerSignal = () => AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
    let finishDispatched = false;
    try {
      if (action === "restore") {
        await readOperatorBrowserAccess(ownerSignal());
        controller.signal.throwIfAborted();
        window.location.replace("/");
        return;
      }
      if (!operatorIdentity.configured() || !window.isSecureContext || !navigator.credentials ||
        typeof PublicKeyCredential === "undefined") throw new Error("المصادقة الآمنة عبر Identity وWebAuthn غير متاحة.");
      if (action === "signIn") {
        if (typeof PublicKeyCredential.parseRequestOptionsFromJSON !== "function") throw new Error("المتصفح لا يدعم مصادقة WebAuthn.");
        const options = await operatorIdentity.beginPasskey(ownerSignal());
        const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(options.options.publicKey);
        const result = await navigator.credentials.get({ publicKey, signal: controller.signal });
        if (!(result instanceof PublicKeyCredential) || typeof result.toJSON !== "function") throw new TypeError("لم يتم الحصول على إثبات المصادقة.");
        controller.signal.throwIfAborted();
        const credential = result.toJSON();
        finishDispatched = true;
        await operatorIdentity.verifyPasskey({ ceremonyId: options.ceremonyId, credential }, ownerSignal());
        setProofs(emptyProofs);
        setSignInUnknown(true);
        notifyOperatorSessionChanged();
        window.location.replace("/");
        return;
      }
      if (typeof PublicKeyCredential.parseCreationOptionsFromJSON !== "function") throw new Error("المتصفح لا يدعم تسجيل WebAuthn.");
      const proof = proofs[action];
      const options = await operatorIdentity.beginEnrollment(action, proof, ownerSignal());
      const publicKey = PublicKeyCredential.parseCreationOptionsFromJSON(options.options.publicKey);
      const result = await navigator.credentials.create({ publicKey, signal: controller.signal });
      if (!(result instanceof PublicKeyCredential) || typeof result.toJSON !== "function") throw new TypeError("لم يتم الحصول على مفتاح المرور.");
      controller.signal.throwIfAborted();
      const credential = result.toJSON();
      finishDispatched = true;
      await operatorIdentity.finishEnrollment(action, { proof, ceremonyId: options.ceremonyId, credential }, ownerSignal());
      setProofs(emptyProofs);
      setEnrollment({ mode: action, status: "confirmed" });

    } catch (error) {
      if (finishDispatched && !denied(error)) {
        if (action === "signIn") {
          setProofs(emptyProofs);
          setSignInUnknown(true);
          setNotice({ mode: action, text: "لم تتأكد نتيجة المصادقة. تحقق من الجلسة لدى Identity قبل بدء مصادقة أخرى." });
        } else if (action !== "restore") {
          setProofs(emptyProofs);
          setEnrollment({ mode: action, status: "unconfirmed" });

        }
      } else if (!controller.signal.aborted) {
        setNotice({ mode: action, text: error instanceof DOMException && error.name === "NotAllowedError"
          ? "لم تكتمل مراسم WebAuthn. يمكنك المحاولة مجددًا."
          : error instanceof Error ? error.message : "تعذر إكمال العملية." });
      }
    } finally {
      if (active.current === controller) {
        active.current = null;
        setBusy(null);
      }
    }
  }

  function enrollmentForm(mode: Enrollment) {
    const recoveryMode = mode === "recovery";
    const titleId = recoveryMode ? "operator-passkey-recovery-title" : "operator-root-bootstrap-title";
    const proofId = recoveryMode ? "operator-recovery-proof" : "operator-bootstrap-proof";
    const disabled = busy !== null || signInUnknown || enrollment !== null;
    return <section aria-labelledby={titleId} key={mode} aria-busy={busy === mode}>
      <h2 id={titleId}>{recoveryMode ? "استرداد مفتاح المرور" : "تسجيل مفتاح المشغل الأول - بيئة اختبار معزولة"}</h2>
      <p>{recoveryMode ? "استخدم تصريح الاسترداد المعتمد من Identity لاستبدال مفتاح المرور. لا يصدر هذا الإجراء جلسة دخول." : "استخدم إثبات التهيئة لمرة واحدة من Identity. لا يصدر التسجيل جلسة دخول."}</p>
      <label htmlFor={proofId}>{recoveryMode ? "رمز الاسترداد المعتمد" : "رمز التهيئة الأولي"}</label>
      <input type="password" className="op-input" id={proofId} value={proofs[mode]} onChange={event => setProofs(current => ({ ...current, [mode]: event.target.value }))}
        autoComplete="off" maxLength={43} disabled={disabled} />
      <OperatorButton variant="primary" loading={busy === mode} disabled={disabled || !isIdentityCredential(proofs[mode])}
        type="button" onClick={() => void execute(mode)}>
        {recoveryMode ? "استعادة مفتاح عبر Windows Hello" : "تسجيل مفتاح عبر Windows Hello"}
      </OperatorButton>
      {enrollment?.mode === mode ? <p role="status">{enrollment.status === "unconfirmed"
        ? "لم تتأكد نتيجة التسجيل. تحقق بتسجيل الدخول ولا تعاود التسجيل في هذه الصفحة."
        : "اكتملت مراسم تسجيل مفتاح المرور. تحقق من هويتك بتسجيل الدخول."}</p> : notice?.mode === mode && <p role="status">{notice.text}</p>}
      {enrollment?.mode === mode && enrollment.status === "unconfirmed" && <a href="#operator-passkey-sign-in">التحقق عبر تسجيل الدخول</a>}
    </section>;
  }
  return <main className={styles.entryLayout} aria-labelledby="operator-entry-title">
    <section className={styles.entryPanel}>
      <h1 id="operator-entry-title">لوحة التحكم</h1>
      {state.status === "checking" || allowed ? <p role="status">جارٍ التحقق من الجلسة.</p>
        : state.status === "verified" ? <p role="status">لا توجد مساحة عمل مخولة.</p>
        : !signInOnThisAddress ? <p>الدخول غير متاح على هذا العنوان. {alternateOrigin && <a href={alternateOrigin}>فتح عنوان المشغل المعتمد</a>}</p>
        : state.status === "unavailable" || state.status === "invalidated" ? <div role="alert">
          {operatorIdentityUnavailableMessage} <a href="/">إعادة التحقق</a>
          {state.status === "unavailable" && <OperatorButton id="operator-session-restore" variant="primary" type="button" loading={busy === "restore"}
            disabled={busy !== null} onClick={() => void execute("restore")}>التحقق من الجلسة لدى Identity</OperatorButton>}
          {notice?.mode === "restore" && <p role="status">{notice.text}</p>}
        </div>
        : <>
          <section aria-label="دخول المشغل" aria-busy={busy !== null}>
            <p>{signInUnknown ? "تحقق من حالة المصادقة قبل بدء مراسم جديدة." : "استخدم مفتاح المرور الآمن عبر WebAuthn لتسجيل الدخول."}</p>
            {notice && (notice.mode === "signIn" || notice.mode === "restore") && <OperatorAlert type="error" title={notice.text} />}
            <p><OperatorButton id="operator-passkey-sign-in" variant="primary" type="button" block
              loading={busy === "signIn" || busy === "restore"} disabled={busy !== null}
              onClick={() => void execute(signInUnknown ? "restore" : "signIn")}>
              {signInUnknown ? "التحقق من الجلسة لدى Identity" : "تسجيل الدخول بمفتاح المرور"}
            </OperatorButton></p>
          </section>
          {bootstrap && enrollmentForm("initial")}
          {recovery && enrollmentForm("recovery")}
        </>}
    </section>
  </main>;
}
