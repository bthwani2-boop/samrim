"use client";
import {
  claimEmployeeRegistration,
  createBrowserEmployees, dshDevelopmentBrowserOrigin,
  type EmployeeRegistrationDraft,
  type EmployeeRegistrationOutcome,
  type EmployeeRegistrationRecovery,
  employeeRegistrationErrorOutcome,
  openEmployeeRegistrationRecovery,
  settleEmployeeRegistration,
} from "@bthwani/dsh";
import type { BrowserIdentitySession } from "@bthwani/identity";
import { identityDevelopmentBrowserOrigin } from "@bthwani/identity";
import { type FormEvent, useLayoutEffect, useRef, useState } from "react";
import styles from "./employees.module.css";

type EmployeeRegistrationResult =
  | { status: "confirmed"; id: string; message: string }
  | { status: Exclude<EmployeeRegistrationOutcome, "confirmed">; message: string };

const registrationRecoveryPort = {
  read: async (key: string) => window.localStorage.getItem(key),
  write: async (key: string, value: string) => { window.localStorage.setItem(key, value); },
  lock: async <T,>(key: string, action: () => Promise<T>): Promise<T> => {
    if (!navigator.locks) throw Error("MUTATION_RECOVERY_LOCK_UNAVAILABLE");
    return navigator.locks.request(key, action);
  },
  digest: async (value: string) => {
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
    return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
  },
  randomUUID: () => crypto.randomUUID(),
};
const fields = [
  { name: "displayName", label: "الاسم الكامل" },
  { name: "department", label: "القسم" },
  { name: "jobTitle", label: "المسمى الوظيفي" },
  { name: "startDate", label: "تاريخ بداية العمل", type: "date" },
] as const;
const emptyDraft: EmployeeRegistrationDraft = { displayName: "", department: "", jobTitle: "", startDate: "" };
const unknownResult: EmployeeRegistrationResult = {
  status: "unknown",
  message: "لم يصل تأكيد الحفظ من DSH. أعد إرسال الطلب الأصلي دون تعديل البيانات.",
};
const recoveryUnavailable: EmployeeRegistrationResult = {
  status: "unknown",
  message: "تعذر استعادة هوية التسجيل. أعد فتح الصفحة قبل المتابعة.",
};
type RegistrationView = Readonly<{
  draft: EmployeeRegistrationDraft;
  recovery: EmployeeRegistrationRecovery | null;
  result: EmployeeRegistrationResult | null;
  pending: boolean;
  locked: boolean;
}>;
type RegistrationSession = {
  actorId: string;
  familyId: string;
  controller: AbortController;
  view: RegistrationView;
};

const initialView: RegistrationView = {
  draft: emptyDraft, recovery: null, result: null, pending: false, locked: false,
};

function isTerminal(result: EmployeeRegistrationResult | null) {
  return result?.status === "confirmed" || result?.status === "denied" || result?.status === "conflict";
}

export default function EmployeeRegistration({
  session: identitySession,
}: Readonly<{ session: BrowserIdentitySession }>) {
  const actorId = identitySession.actorId;
  const [view, setView] = useState(initialView);
  const activeSession = useRef<RegistrationSession | null>(null);

  useLayoutEffect(() => {
    const session: RegistrationSession = { actorId, familyId: identitySession.familyId, controller: new AbortController(), view: initialView };
    activeSession.current = session;
    setView(initialView);

    function restore(next: RegistrationView) {
      if (session.controller.signal.aborted) return;
      session.view = next;
      setView(next);
    }

    void openEmployeeRegistrationRecovery(registrationRecoveryPort, "company", actorId).then(recovery => {
      restore({ ...initialView, recovery });
    }).catch(() => {
      restore({ ...initialView, result: recoveryUnavailable });
    });

    // Cancel before a departing screen can claim a new durable attempt.
    return () => {
      session.controller.abort();
      if (activeSession.current === session) activeSession.current = null;
    };
  }, [actorId, identitySession.familyId]);

  function publish(session: RegistrationSession, next: RegistrationView) {
    if (activeSession.current !== session || session.controller.signal.aborted) return false;
    session.view = next;
    setView(next);
    return true;
  }

  function currentSession() {
    const session = activeSession.current;
    if (!session || session.actorId !== actorId || session.familyId !== identitySession.familyId || session.view !== view || session.controller.signal.aborted ||
      session.view.pending || isTerminal(session.view.result) || !session.view.recovery) return null;
    return session;
  }

  async function submitRegistration(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const session = currentSession();
    if (!session || !view.recovery) return;
    const { signal } = session.controller;
    publish(session, { ...view, pending: true });

    try {
      const claimed = await claimEmployeeRegistration(registrationRecoveryPort, view.recovery, view.draft, signal);
      if (signal.aborted) return;
      if (claimed.status !== "claimed") {
        publish(session, {
          ...session.view,
          pending: false,
          recovery: claimed.status === "changed" ? null : view.recovery,
          result: {
            status: "invalid",
            message: claimed.status === "changed"
              ? "تغيرت محاولة التسجيل في نافذة أخرى. أعد فتح الصفحة قبل المتابعة."
              : "راجع البيانات أو أعد إدخال القيم الأصلية للمحاولة السابقة.",
          },
        });
        return;
      }

      const { operationId: _operationId, ...draft } = claimed.input;
      if (!publish(session, { ...session.view, draft, recovery: claimed.recovery, locked: true })) return;
      let outcome: EmployeeRegistrationResult;
      const lifetime = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
      try {
        lifetime.throwIfAborted();
        const owner = createBrowserEmployees(identityDevelopmentBrowserOrigin, dshDevelopmentBrowserOrigin, identitySession, { kind: "company" });
        const id = (await owner.register(claimed.input, lifetime)).value;
        lifetime.throwIfAborted();
        outcome = { status: "confirmed", id, message: "تم تأكيد حفظ سجل الموظف لدى DSH." };
      } catch (error) {
        const status = lifetime.aborted ? "unknown" : employeeRegistrationErrorOutcome(error);
        if (status === "invalid") outcome = { status, message: "راجع الاسم والقسم والمسمى الوظيفي وتاريخ بداية العمل." };
        else if (status === "denied") outcome = { status, message: "لم تعد الجلسة أو صلاحية الموظفين سارية." };
        else if (status === "conflict") outcome = { status, message: "استُخدم هذا الطلب ببيانات مختلفة. راجع قائمة الموظفين قبل إنشاء طلب جديد." };
        else outcome = { status: "unknown", message: "لم يصل تأكيد الحفظ من DSH. أعد إرسال الطلب الأصلي دون تعديل البيانات أو مغادرة الصفحة." };
      }
      if (outcome.status === "invalid" && claimed.replay) outcome = unknownResult;

      // Once dispatched, reconcile the original generation even if its screen has departed.
      // Never publish the result or navigate on behalf of a replacement session.
      let settled: EmployeeRegistrationRecovery;
      try {
        settled = await settleEmployeeRegistration(registrationRecoveryPort, claimed.recovery, outcome.status, claimed.replay);
      } catch {
        if (outcome.status === "confirmed") {
          publish(session, { ...session.view, draft: emptyDraft, pending: false, recovery: null, result: outcome });
        } else {
          publish(session, { ...session.view, pending: false, recovery: null, result: recoveryUnavailable });
        }
        return;
      }

      const next: RegistrationView = {
        draft: outcome.status === "confirmed" || outcome.status === "denied" ? emptyDraft : draft,
        recovery: settled,
        result: outcome,
        pending: false,
        locked: outcome.status !== "invalid",
      };
      if (publish(session, next) && outcome.status === "confirmed") {
        try { window.location.assign(`/hr/employees/${encodeURIComponent(outcome.id)}`); }
        catch { /* Keep the confirmed result and its explicit detail link. */ }
      }
    } catch {
      // A failed claim may already have persisted its opaque identity; reopen
      // the owner recovery rather than admitting a new attempt from stale state.
      publish(session, { ...session.view, pending: false, recovery: null, result: recoveryUnavailable });
    }
  }

  const { draft, recovery, result, pending, locked } = view;
  const replay = recovery?.attempt && !recovery.attempt.settled;
  return (
    <form aria-labelledby="employee-registration-heading" method="post" onSubmit={submitRegistration} className={styles.registration}>
      <h2 id="employee-registration-heading">إضافة موظف</h2>
      {result?.status !== "denied" && result?.status !== "confirmed" && (
        <fieldset className={styles.fields} disabled={!recovery || pending || isTerminal(result)}>
          {replay && <p>توجد محاولة تسجيل سابقة. أدخل بياناتها الأصلية لإعادة التأكيد.</p>}
          {fields.map(field => (
            <label key={field.name}>
              {field.label}
              <input name={field.name} required
                type={"type" in field ? field.type : "text"}
                readOnly={locked} value={draft[field.name]}
                onChange={event => {
                  const session = currentSession();
                  if (!session || locked) return;
                  publish(session, {
                    ...view,
                    draft: { ...draft, [field.name]: event.target.value },
                    result: result?.status === "invalid" ? null : result,
                  });
                }}
              />
            </label>
          ))}
          <button type="submit">{pending ? "جارٍ الحفظ…" : replay ? "إعادة إرسال الطلب الأصلي" : "حفظ سجل الموظف"}</button>
        </fieldset>
      )}
      {result ? <p role={result.status === "confirmed" ? "status" : "alert"}>{result.message}</p> : null}
      {result?.status === "confirmed" && <a href={`/hr/employees/${encodeURIComponent(result.id)}`}>فتح سجل الموظف</a>}
    </form>
  );
}
