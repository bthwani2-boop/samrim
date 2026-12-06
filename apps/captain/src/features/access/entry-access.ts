import { CaptainStandingError, captainStandingFrom } from "@bthwani/dsh";
import { IdentityClientError, identitySessionExpiryMilliseconds, isIdentityPhoneCode, normalizeYemeniMobile } from "@bthwani/identity";
import { createCaptainAccessLifetime } from "./access-lifetime.ts";
import { type CaptainAdmissionPort, type CaptainAdmissionState, captainFamily } from "./admission-contract.ts";
import { hasActiveCaptainSession } from "./captain-session.ts";

type Admission = CaptainAdmissionState;
type Port = CaptainAdmissionPort;
type EntryOperation = "read" | "request" | "verify" | "leave";
type EntryFailure = Readonly<{ kind: "input"; field: "phone" | "code" }> |
  Readonly<{ kind: "operation"; operation: EntryOperation; cause: unknown }>;

export type EntryAccess = Readonly<{
  admission: Admission | null;
  busy: boolean;
  error: EntryFailure | null;
  phone: string;
  ticket: string;
  code: string;
  pending: boolean;
}>;
const initial: EntryAccess = Object.freeze({
  admission: null, busy: false, error: null, phone: "", ticket: "", code: "", pending: false,
});

type Outcome = { change: Partial<EntryAccess>; expiresAt?: number; reconcile?: { actor?: string; familyId?: string } };

export function captainEntryErrorMessage(error: EntryAccess["error"]): string {
  if (!error) return "";
  if (error.kind === "input") return error.field === "phone"
    ? "أدخل رقم هاتف يمنيًا صالحًا."
    : "أدخل رمز التحقق المكوّن من ستة أرقام.";
  const { cause, operation } = error;
  if (cause instanceof IdentityClientError) {
    switch (cause.code) {
      case "CAPTAIN_NOT_APPROVED": return "أهلية الكابتن غير معتمدة لدى بثواني.";
      case "CAPTAIN_NOT_ACTIVE": return "حساب الكابتن موقوف أو غير نشط.";
      case "VERIFICATION_REQUIRED": return "يلزم التحقق من الهوية أولًا.";
      case "PHONE_CHALLENGE_LIMIT": return cause.retryAfterSeconds === undefined
        ? "انتظر قليلًا قبل طلب رمز آخر."
        : `يمكنك طلب رمز جديد بعد ${cause.retryAfterSeconds} ثانية.`;
      case "OPERATION_RESULT_UNKNOWN": return "نتيجة العملية غير مؤكدة. تحقق من حالة الحساب قبل إعادة المحاولة.";
      case "PHONE_CHALLENGE_CONSUMED": return "استخدمت خدمة الهوية الرمز بالفعل، لكن تعذّر إكمال دخول الكابتن. اطلب رمزًا جديدًا.";
      case "SIGN_OUT_REQUIRED": return "توجد جلسة سابقة أو تحقق غير مكتمل. سجّل الخروج أو أعد التحقق من حالة الحساب قبل طلب رمز آخر.";
      case "SESSION_CONTEXT_CHANGED": case "CAPTAIN_CONTEXT_CHANGED": return "تغيّرت جلسة الكابتن. أعد التحقق من الحساب الحالي قبل أي إجراء.";
      case "UNAUTHORIZED": return operation === "verify"
        ? "الرمز غير صالح أو انتهت محاولاته. تحقّق منه أو اطلب رمزًا جديدًا."
        : "انتهت الجلسة أو لم يتم التحقق منها.";
      case "INVALID_REQUEST": return operation === "request" ? "تحقّق من رقم الهاتف وأعد المحاولة."
        : operation === "verify" ? "تحقّق من رمز التحقق وأعد المحاولة."
        : "تعذّر قبول طلب الجلسة. أعد التحقق من حالة الحساب.";
    }
  }
  if (cause instanceof CaptainStandingError) {
    if (cause.code === "OPERATION_RESULT_UNKNOWN") return "نتيجة تسجيل طلب الكابتن غير مؤكدة؛ قد يكون DSH حفظه. تحقق من حالة الطلب لدى المشغّل قبل إعادة التقديم.";
    if (cause.code === "CAPTAIN_NOT_ELIGIBLE") return "طلب الكابتن غير معتمد أو تم تعليق الأهلية.";
  }
  return "تعذّر التحقق من حساب الكابتن. أعد المحاولة عند استقرار الاتصال.";
}

// Entry owns the unsubmitted phone form and presentation, not credentials.
export function createCaptainEntryAccess(port: Port) {
  let snapshot = initial;
  const listeners = new Set<() => void>();
  const lifetime = createCaptainAccessLifetime(() => publish(initial), visit => {
    void read(visit);
  }, visit => {
    if (snapshot.admission?.session || (!snapshot.admission && !snapshot.error)) void read(visit);
  });

  function publish(next: EntryAccess) {
    if (snapshot === next) return;
    snapshot = Object.freeze(next);
    for (const notify of listeners) notify();
  }
  function update(change: Partial<EntryAccess>) {
    publish({ ...snapshot, ...change });
  }
  function sessionLive(value: EntryAccess) {
    const session = value.admission?.session;
    if (!session) return true;
    const at = identitySessionExpiryMilliseconds(session.sessionExpiresAt);
    return at !== null && lifetime.isLive(at);
  }
  function getSnapshot() {
    return sessionLive(snapshot) ? snapshot : initial;
  }
  function isGuest(value: EntryAccess) {
    return value.admission?.enabled &&
      !value.admission.recoveryRequired && value.admission.session === null;
  }
  function verified(value: Admission) {
    if (!value.session) return null;
    if (!value.enabled || !hasActiveCaptainSession(value.session)) throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
    if (value.recoveryRequired) {
      if (value.familyId === undefined || value.standing !== undefined) throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
    } else {
      if (!value.standingReady) throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
      captainStandingFrom(value.standing, value.session.actorId);
    }
    const at = identitySessionExpiryMilliseconds(value.session.sessionExpiresAt);
    if (at === null || !lifetime.isLive(at)) throw new IdentityClientError(401, "UNAUTHORIZED");
    return at;
  }
  function consumed(error: unknown) {
    return error instanceof IdentityClientError &&
      ["PHONE_CHALLENGE_CONSUMED", "OPERATION_RESULT_UNKNOWN", "SIGN_OUT_REQUIRED", "CAPTAIN_NOT_APPROVED", "CAPTAIN_NOT_ACTIVE", "SESSION_CONTEXT_CHANGED", "CAPTAIN_CONTEXT_CHANGED"].includes(error.code) ||
      error instanceof CaptainStandingError &&
      ["CAPTAIN_NOT_ELIGIBLE", "OPERATION_RESULT_UNKNOWN"].includes(error.code);
  }

  function run(visit: object, kind: EntryOperation,
    task: (signal: AbortSignal) => Promise<Outcome>, withdraw = false, resetForm = false) {
    return lifetime.run(visit, {
      timeout: 20_000,
      start() {
        if (withdraw) lifetime.clearExpiry();
        if (resetForm) publish({ ...initial, busy: true });
        else update({ busy: true, error: null, ...(withdraw ? { admission: null } : {}) });
      },
      task,
      success({ change, expiresAt, reconcile }) {
        // Reserve the actor-bound follow-up before any refreshable publication.
        if (reconcile) {
          void read(visit, reconcile.actor, true, reconcile.familyId);
          return;
        }
        const next = { ...snapshot, ...change, busy: false };
        if (expiresAt !== undefined) {
          if (!lifetime.isLive(expiresAt)) {
            publish({ ...initial, error: { kind: "operation", operation: kind, cause: new IdentityClientError(401, "UNAUTHORIZED") } });
            return;
          }
          lifetime.scheduleExpiry(visit, expiresAt, () => {
            if (snapshot.admission === next.admission) void read(visit);
          });
        }
        publish(next);
      },
      failure(error) {
        if (kind === "read" || kind === "leave" || consumed(error)) {
          lifetime.clearExpiry();
          update({ admission: null, ticket: "", code: "", pending: false, busy: false, error: { kind: "operation", operation: kind, cause: error } });
        } else {
          update({ busy: false, error: { kind: "operation", operation: kind, cause: error } });
        }
      },
      timeoutReached() {
        lifetime.clearExpiry();
        publish({ ...initial, error: { kind: "operation", operation: kind, cause: new IdentityClientError(0,
          kind === "read" ? "OWNER_UNAVAILABLE" : "OPERATION_RESULT_UNKNOWN") } });
      },
    });
  }
  function read(visit: object, expectedActor?: string, resetForm = false, familyId?: string) {
    return run(visit, "read", async signal => {
      const expected = expectedActor !== undefined && familyId !== undefined ? { actorId: expectedActor, familyId } : undefined;
      const observed = expected ? await port.read(signal, expected) : await port.read(signal);
      signal.throwIfAborted();
      const at = verified(observed);
      if ((expectedActor !== undefined && observed.session?.actorId !== expectedActor) || (familyId !== undefined && observed.familyId !== familyId)) {
        throw new IdentityClientError(409, "CAPTAIN_CONTEXT_CHANGED");
      }
      const admission = Object.freeze({ ...observed,
        session: observed.session ? Object.freeze({ ...observed.session }) : null,
        ...(observed.standing ? { standing: Object.freeze({ ...observed.standing }) } : {}),
      });
      const change = admission.session || admission.recoveryRequired || !admission.enabled
        ? { admission, phone: "", ticket: "", code: "", pending: false }
        : { admission };
      return at === null ? { change } : { change, expiresAt: at };
    }, true, resetForm);
  }
  function canAct(expected: EntryAccess) {
    const visit = lifetime.capture();
    return visit && !lifetime.busy() && snapshot === expected ? visit : undefined;
  }
  return {
    getSnapshot,
    getServerSnapshot: () => initial,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
    focus: lifetime.focus,
    refresh(expected: EntryAccess) {
      const visit = lifetime.capture();
      if (visit && !lifetime.busy() && getSnapshot() === expected) void read(visit);
    },
    setPhone(expected: EntryAccess, value: string) {
      if (lifetime.capture() && !lifetime.busy() && isGuest(snapshot) && snapshot.admission === expected.admission && !snapshot.ticket) update({ phone: value, error: snapshot.error?.kind === "input" ? null : snapshot.error });
    },
    setCode(expected: EntryAccess, value: string) {
      if (lifetime.capture() && !lifetime.busy() && isGuest(snapshot) && snapshot.admission === expected.admission &&
        snapshot.ticket && snapshot.ticket === expected.ticket) update({ code: value, error: snapshot.error?.kind === "input" ? null : snapshot.error });
    },
    editPhone(expected: EntryAccess) {
      if (canAct(expected) && isGuest(expected) && expected.ticket) update({ ticket: "", code: "", error: null });
    },
    requestCode(expected: EntryAccess) {
      const visit = canAct(expected);
      if (!visit || !isGuest(expected) || !expected.admission?.standingReady || expected.ticket) return;
      const phone = normalizeYemeniMobile(expected.phone);
      if (!phone) { update({ error: { kind: "input", field: "phone" } }); return; }
      void run(visit, "request", async signal => ({ change: {
        ticket: await port.requestCode(phone, signal), code: "", pending: false,
      } }));
    },
    verify(expected: EntryAccess) {
      const visit = canAct(expected);
      if (!visit || !isGuest(expected) || !expected.admission?.standingReady || !expected.ticket) return;
      if (!isIdentityPhoneCode(expected.code)) { update({ error: { kind: "input", field: "code" } }); return; }
      void run(visit, "verify", async signal => {
        const result = await port.verify(expected.ticket, expected.code, signal);
        if (result.state === "pending") return { change: { ticket: "", code: "", pending: true } };
        if (!hasActiveCaptainSession(result.session)) {
          throw new IdentityClientError(502, "PHONE_CHALLENGE_CONSUMED");
        }
        // Only a fresh, matching-actor owner read may publish admission.
        return { change: initial, reconcile: { actor: result.session.actorId, ...(result.familyId === undefined ? {} : { familyId: result.familyId }) } };
      });
    },
    signOut(expected: EntryAccess) {
      const visit = canAct(expected);
      if (!visit || !expected.admission?.enabled) return;
      const session = expected.admission.session;
      if (session && (!hasActiveCaptainSession(session) || !sessionLive(expected))) {
        void read(visit);
        return;
      }
      if (!session && !expected.admission.recoveryRequired) return;
      void run(visit, "leave", async signal => {
        const family = captainFamily(session, expected.admission?.familyId);
        if (family) await port.leave(signal, family.actorId, family.familyId);
        else await port.leave(signal, session?.actorId);
        return { change: initial, reconcile: {} };
      }, true);
    },
  };
}
