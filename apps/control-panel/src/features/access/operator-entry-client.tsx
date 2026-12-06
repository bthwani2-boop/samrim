"use client";
import { useEffect } from "react";
import styles from "../operator-shell/operator-shell.module.css";
import { visibleWorkspaceEntries } from "../session/operator-permissions";
import { useOperatorSession } from "../session/operator-session-context";
import OperatorBootstrapForm from "./operator-bootstrap-form";
import OperatorPasskeyForm from "./operator-passkey-form";
import { operatorIdentityUnavailableMessage } from "./operator-workspace-gate";

export default function OperatorEntryClient({ signInOnThisAddress, bootstrap, recovery, alternateOrigin }: Readonly<{ signInOnThisAddress: boolean; bootstrap: boolean; recovery: boolean; alternateOrigin: string | null }>) {
  const state = useOperatorSession();
  const allowed = state.status === "verified" && visibleWorkspaceEntries(state.access.grants, state.access.originalOperator).length > 0;
  useEffect(() => { if (allowed) window.location.replace(state.status === "verified" && state.access.grants.length ? "/workspace" : "/access"); }, [allowed, state]);
  return <main className={styles.entryLayout} aria-labelledby="operator-entry-title">
    <section className={styles.entryPanel}>
      <h1 id="operator-entry-title">دخول المشغّل</h1>
      {state.status === "checking" || allowed ? <p role="status">جارٍ التحقق من الجلسة.</p>
        : state.status === "verified" ? <p role="status">لا توجد صلاحيات عمل حالية.</p>
        : !signInOnThisAddress ? <p>الدخول غير متاح على هذا العنوان. {alternateOrigin && <a href={alternateOrigin}>فتح العنوان المعتمد</a>}</p>
        : state.status === "unavailable" || state.status === "invalidated" ? <div role="alert">{operatorIdentityUnavailableMessage} <a href="/">إعادة التحقق</a><OperatorPasskeyForm recoveryOnly /></div>
        : <><OperatorPasskeyForm />{bootstrap && <OperatorBootstrapForm mode="initial" />}{recovery && <OperatorBootstrapForm mode="recovery" />}</>}
    </section>
  </main>;
}
