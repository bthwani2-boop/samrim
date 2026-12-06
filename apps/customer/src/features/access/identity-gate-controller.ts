import { createHttpDeadline, type HttpDeadline } from "@bthwani/http-json";
import { IdentityClientError, identitySessionExpiryMilliseconds, isIdentityPhoneCode, normalizeYemeniMobile, type VerifiedIdentitySession } from "@bthwani/identity";
import { createPrivatePresentationScope, type PrivatePresentationScope } from "./private-presentation-scope.ts";

type Session = VerifiedIdentitySession & { familyId?: string };
type Transport = Readonly<{
  read: (signal: AbortSignal) => Promise<{ enabled: boolean; session: Session | null }>;
  request: (phone: string, signal: AbortSignal) => Promise<string>;
  verify: (ticket: string, code: string, signal: AbortSignal) => Promise<Session>;
  leave: (signal: AbortSignal, actor: string, familyId?: string) => Promise<void>;
}>;
export type IdentityGateView = Readonly<{
  enabled: boolean | null;
  session: Session | null;
  phone: string;
  ticket: string;
  code: string;
  busy: boolean;
  message: string;
}>;
export const emptyIdentityGate: IdentityGateView = Object.freeze({
  enabled: null, session: null, phone: "", ticket: "", code: "", busy: false, message: "",
});
const unavailableMessage = "تعذّر تأكيد الهوية لدى الخدمة. حاول مجددًا.";

function friendlyError(error: unknown): string {
  if (error instanceof IdentityClientError) {
    if (error.code === "PHONE_CHALLENGE_LIMIT") return error.retryAfterSeconds === undefined
      ? "انتظر قليلًا قبل طلب رمز آخر."
      : `يمكنك طلب رمز جديد بعد ${error.retryAfterSeconds} ثانية.`;
    if (error.code === "UNAUTHORIZED") return "الرمز غير صالح أو انتهت صلاحية المحاولة.";
    if (error.code === "SIGN_OUT_REQUIRED") return "سجّل الخروج قبل تبديل الحساب.";
    if (error.code === "CUSTOMER_CONTEXT_CHANGED") return "تغيّر سياق الحساب؛ أعد التحقق قبل تسجيل الخروج.";
    if (error.code === "INVALID_REQUEST") return "تحقّق من صيغة الرقم أو الرمز.";
    if (error.code === "OPERATION_RESULT_UNKNOWN") return "تعذّر تأكيد النتيجة؛ أعد قراءة الجلسة قبل إعادة المحاولة.";
  }
  return unavailableMessage;
}
type Work = { kind: "read" | "credential"; controller: AbortController; deadline: HttpDeadline; timer?: ReturnType<typeof setTimeout> };

// The authentication flow remains with Identity transport; the route owns
// interaction and cancellation, and the shared presentation owner owns time.
export function createCustomerIdentityGate(active: () => boolean, transport: Transport, publish: (view: IdentityGateView) => void) {
  let state = emptyIdentityGate;
  let stopped = false;
  let work: Work | undefined;
  let evidence: PrivatePresentationScope | undefined;
  const lifetime = createPrivatePresentationScope(active, scope => {
    evidence = scope;
    return () => { if (evidence === scope) evidence = undefined; };
  }, { onExpired: () => {
    if (interactive()) {
      invalidate();
      refresh();
    }
  } });

  function interactive() { return !stopped && active(); }
  function update(next: Partial<IdentityGateView>) {
    state = Object.freeze({ ...state, ...next });
    publish(state);
  }
  function conceal() {
    lifetime.hide();
    update({ session: null, enabled: null });
  }
  function retire(operation: Work) {
    if (work !== operation) return false;
    work = undefined;
    clearTimeout(operation.timer);
    return true;
  }
  function invalidate(clearInputs = false) {
    const old = work;
    if (old) retire(old);
    lifetime.hide();
    // Clear the current generation before any transport abort can reenter.
    try {
      update({ session: null, enabled: null, busy: false, message: "",
        ...(clearInputs ? { phone: "", ticket: "", code: "" } : {}) });
    } finally { old?.controller.abort(); }
  }
  function owns(operation: Work) {
    return interactive() && work === operation;
  }
  function expireWork(operation: Work) {
    if (!owns(operation) || operation.controller.signal.aborted) return;
    // Read timeouts release the slot. Credential timeouts never authorize
    // replay while the transport is still settling the original operation.
    if (operation.kind === "read") {
      retire(operation);
      lifetime.hide();
      update({ session: null, enabled: null, busy: false, message: unavailableMessage });
    } else {
      lifetime.hide();
      update({ session: null, enabled: null, message: unavailableMessage });
    }
    operation.controller.abort();
  }
  function canSettle(operation: Work) {
    if (!owns(operation) || operation.controller.signal.aborted) return false;
    if (operation.deadline.remaining() > 0 && lifetime.isTimeValid()) return true;
    expireWork(operation);
    return false;
  }
  function confirmed(expected: IdentityGateView) {
    return interactive() && expected === state && state.enabled === true && state.session !== null && evidence?.isCurrent() === true;
  }
  function admitSession(session: Session) {
    const expiry = identitySessionExpiryMilliseconds(session.sessionExpiresAt);
    if (session.role !== "customer" || expiry === null || !lifetime.isTimeValid(expiry)) return false;
    lifetime.hide();
    lifetime.sync();
    return evidence?.admitExpiry(expiry) === true;
  }
  async function run(kind: "read" | "credential", action: (operation: Work) => Promise<void>) {
    if (!interactive() || work) return;
    if (!lifetime.isTimeValid()) {
      conceal();
      update({ message: unavailableMessage });
      return;
    }
    const operation: Work = { kind, controller: new AbortController(), deadline: createHttpDeadline(20000) };
    work = operation;
    update({ busy: true, message: "" });
    if (!canSettle(operation)) {
      if (retire(operation)) update({ busy: false });
      operation.controller.abort();
      return;
    }
    operation.timer = setTimeout(() => expireWork(operation), Math.ceil(operation.deadline.remaining()));
    try {
      await action(operation);
    } catch (error) {
      if (owns(operation)) {
        if (operation.controller.signal.aborted ||
            (error instanceof IdentityClientError && error.code === "OPERATION_RESULT_UNKNOWN")) conceal();
        update({ message: friendlyError(error) });
      }
    } finally {
      if (retire(operation)) update({ busy: false });
    }
  }
  function refresh(silent = false) {
    if (!interactive() || work) return;
    if (state.session && evidence?.isCurrent() !== true) {
      invalidate();
      silent = false;
    }
    const previous = silent ? evidence : undefined;
    void run("read", async operation => {
      if (!silent) conceal();
      if (!canSettle(operation)) return;
      try {
        const result = await transport.read(operation.controller.signal);
        if (!canSettle(operation)) return;
        if (previous && !previous.isCurrent()) {
          conceal();
          throw new IdentityClientError(0, "OWNER_RESPONSE_STALE");
        }
        if (result.session && (!result.enabled || !admitSession(result.session))) {
          conceal();
          throw new IdentityClientError(0, "OWNER_RESPONSE_STALE");
        }
        if (!result.session) lifetime.hide();
        update({ enabled: result.enabled, session: result.enabled ? result.session : null,
          ...(result.session ? { ticket: "", code: "", phone: "" } : {}) });
      } catch (error) {
        if (canSettle(operation)) conceal();
        throw error;
      }
    });
  }
  function canEdit() {
    return interactive() && !work && state.enabled === true && !state.session;
  }
  function requestCode(expected: IdentityGateView) {
    if (!canEdit() || expected !== state) return;
    const phone = normalizeYemeniMobile(state.phone);
    if (!phone) return;
    void run("credential", async operation => {
      if (!canSettle(operation)) return;
      const ticket = await transport.request(phone, operation.controller.signal);
      if (canSettle(operation)) update({ ticket, code: "" });
    });
  }
  function verify(expected: IdentityGateView) {
    if (!canEdit() || expected !== state || !state.ticket || !isIdentityPhoneCode(state.code)) return;
    const { ticket, code } = state;
    void run("credential", async operation => {
      if (!canSettle(operation)) return;
      const session = await transport.verify(ticket, code, operation.controller.signal);
      if (!canSettle(operation)) return;
      if (!admitSession(session)) throw new IdentityClientError(502, "OPERATION_RESULT_UNKNOWN");
      update({ session, enabled: true, ticket: "", code: "", phone: "" });
    });
  }
  function signOut(expected: IdentityGateView) {
    if (!confirmed(expected) || !state.session || work) return;
    const { actorId, familyId, sessionExpiresAt } = state.session;
    const expiry = identitySessionExpiryMilliseconds(sessionExpiresAt);
    const previous = evidence;
    void run("credential", async operation => {
      if (!canSettle(operation) || previous?.isCurrent() !== true) { conceal(); return; }
      conceal();
      if (!canSettle(operation)) return;
      if (expiry === null || !lifetime.isTimeValid(expiry)) return;
      await transport.leave(operation.controller.signal, actorId, familyId);
      if (canSettle(operation)) update({ enabled: true, ticket: "", code: "", phone: "" });
    });
  }
  const poll = setInterval(() => {
    if (interactive() && (state.session || state.enabled === null)) refresh(true);
  }, 30000);
  return {
    visible(expected: IdentityGateView): IdentityGateView {
      if (!interactive() || expected !== state) return emptyIdentityGate;
      if (state.session && !confirmed(expected)) return { ...state, enabled: null, session: null };
      return state;
    },
    confirmed,
    refresh: (expected?: IdentityGateView) => { if (expected === undefined || expected === state) refresh(); },
    sync: () => refresh(),
    hide: () => invalidate(),
    stop() { if (!stopped) { stopped = true; clearInterval(poll); invalidate(true); lifetime.dispose(); } },
    setPhone(value: string) { if (canEdit() && !state.ticket) update({ phone: value }); },
    setCode(value: string) { if (canEdit() && state.ticket) update({ code: value }); },
    changePhone(expected: IdentityGateView) { if (canEdit() && expected === state) update({ ticket: "", code: "", message: "" }); },
    requestCode, verify, signOut,
  };
}
