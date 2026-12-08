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
type Work = {
  kind: "read" | "credential"; controller: AbortController; deadline: HttpDeadline;
  timer?: ReturnType<typeof setTimeout> | undefined; expired: boolean;
};
type Projection = Partial<IdentityGateView>;

// Identity owns authentication and its verified receipts. The presentation
// owns one generation and its original elapsed budget. Every observation,
// cleanup and publication must still belong to that generation. A timed-out
// credential keeps its slot until the original transport actually settles.
export function createCustomerIdentityGate(active: () => boolean, transport: Transport, publish: (view: IdentityGateView) => void) {
  let state = emptyIdentityGate;
  let stopped = false;
  let generation: object = {};
  let work: Work | undefined;
  let evidence: PrivatePresentationScope | undefined;
  const lifetime = createPrivatePresentationScope(active, scope => {
    evidence = scope;
    return () => { if (evidence === scope) evidence = undefined; };
  }, { onExpired: () => {
    const expected = generation;
    if (interactive(expected)) {
      invalidate();
      refresh();
    }
  } });

  function interactive(expected = generation) {
    if (stopped || generation !== expected) return false;
    const foreground = active();
    return foreground && !stopped && generation === expected;
  }
  function update(next: Projection, expected = generation) {
    if (generation !== expected) return;
    state = Object.freeze({ ...state, ...next });
    publish(state);
  }
  function clearTimer(operation: Work) {
    const timer = operation.timer;
    operation.timer = undefined;
    if (timer !== undefined) clearTimeout(timer);
  }
  function invalidate(clearInputs = false) {
    const old = work;
    const next = {};
    generation = next;
    work = undefined;
    try {
      if (old) clearTimer(old);
      if (generation !== next) return;
      lifetime.hide();
      update({ session: null, enabled: null, busy: false, message: "",
        ...(clearInputs ? { phone: "", ticket: "", code: "" } : {}) }, next);
    } finally { old?.controller.abort(); }
  }
  function owns(operation: Work) {
    return work === operation && generation === operation && interactive(operation) && work === operation;
  }
  function expireWork(operation: Work) {
    if (!owns(operation) || operation.expired || operation.controller.signal.aborted) return;
    operation.expired = true;
    if (operation.kind === "read") work = undefined;
    try {
      clearTimer(operation);
      if (generation !== operation) return;
      lifetime.hide();
      update({ session: null, enabled: null, busy: operation.kind === "credential", message: unavailableMessage }, operation);
    } finally { operation.controller.abort(); }
  }
  function canSettle(operation: Work) {
    if (!owns(operation) || operation.expired || operation.controller.signal.aborted) return false;
    const timeValid = lifetime.isTimeValid();
    // Sample the elapsed deadline after the Identity observation, not before.
    const remaining = operation.deadline.remaining();
    if (work !== operation || generation !== operation || stopped || operation.controller.signal.aborted || operation.expired) return false;
    if (timeValid && remaining > 0) return true;
    expireWork(operation);
    return false;
  }
  function conceal(operation: Work) {
    if (!owns(operation)) return;
    lifetime.hide();
    update({ session: null, enabled: null }, operation);
  }
  function confirmed(expected: IdentityGateView) {
    const token = generation;
    if (expected !== state || state.enabled !== true || state.session === null || !interactive(token)) return false;
    const admitted = evidence?.isCurrent() === true;
    return admitted && generation === token && expected === state && !stopped;
  }
  function admitSession(operation: Work, session: Session) {
    if (!canSettle(operation)) return false;
    const expiry = identitySessionExpiryMilliseconds(session.sessionExpiresAt);
    if (session.role !== "customer" || expiry === null || !lifetime.isTimeValid(expiry) || !canSettle(operation)) return false;
    lifetime.hide();
    if (!canSettle(operation)) return false;
    lifetime.sync();
    if (!canSettle(operation)) return false;
    const admitted = evidence?.admitExpiry(expiry) === true;
    return admitted && canSettle(operation);
  }

  function finish(operation: Work, projection: Projection) {
    if (work !== operation || generation !== operation) return;
    clearTimer(operation);
    if (!canSettle(operation)) return;
    work = undefined;
    update({ ...projection, busy: false }, operation);
  }
  async function run(kind: Work["kind"], action: (operation: Work) => Promise<Projection | undefined>) {
    const expected = generation;
    if (work || !interactive(expected)) return;
    const timeValid = lifetime.isTimeValid();
    if (generation !== expected || stopped || work) return;
    if (!timeValid) {
      lifetime.hide();
      update({ session: null, enabled: null, message: unavailableMessage }, expected);
      return;
    }
    const operation: Work = { kind, controller: new AbortController(), deadline: createHttpDeadline(20000), expired: false };
    if (generation !== expected || stopped || work) return;
    generation = operation;
    work = operation;
    try {
      update({ busy: true, message: "" }, operation);
      if (!canSettle(operation)) return;
      const timer = setTimeout(() => expireWork(operation), Math.ceil(operation.deadline.remaining()));
      if (work !== operation || generation !== operation || operation.expired) {
        clearTimeout(timer);
        return;
      }
      operation.timer = timer;
      if (!canSettle(operation)) return;
      const projection = await action(operation);
      if (projection !== undefined) finish(operation, projection);
    } catch (error) {
      if (canSettle(operation)) {
        if (kind === "read" || (error instanceof IdentityClientError && error.code === "OPERATION_RESULT_UNKNOWN")) {
          lifetime.hide();
          finish(operation, { session: null, enabled: null, message: friendlyError(error) });
        } else finish(operation, { message: friendlyError(error) });
      }
    } finally {
      // The original credential (including an uncooperative dependency)
      // is now settled. Retired work cannot release a successor's slot.
      if (work === operation && generation === operation) {
        clearTimer(operation);
        if (work === operation && generation === operation) {
          work = undefined;
          update({ busy: false }, operation);
        }
      }
    }
  }
  function refresh(silent = false) {
    const expected = generation;
    if (work || !interactive(expected)) return;
    if (state.session && evidence?.isCurrent() !== true) {
      if (generation !== expected) return;
      invalidate();
      silent = false;
    }
    const previous = silent ? evidence : undefined;
    void run("read", async operation => {
      if (!silent) conceal(operation);
      if (!canSettle(operation)) return;
      const result = await transport.read(operation.controller.signal);
      if (!canSettle(operation)) return;
      if (previous && !previous.isCurrent()) throw new IdentityClientError(0, "OWNER_RESPONSE_STALE");
      if (!canSettle(operation)) return;
      if (result.session && (!result.enabled || !admitSession(operation, result.session))) {
        throw new IdentityClientError(0, "OWNER_RESPONSE_STALE");
      }
      if (!result.session) lifetime.hide();
      if (!canSettle(operation)) return;
      return { enabled: result.enabled, session: result.enabled ? result.session : null,
        ...(result.session ? { ticket: "", code: "", phone: "" } : {}) };
    });
  }
  function canEdit(expected = state) {
    return expected === state && interactive() && expected === state && !work && state.enabled === true && !state.session;
  }
  function requestCode(expected: IdentityGateView) {
    if (!canEdit(expected)) return;
    const phone = normalizeYemeniMobile(expected.phone);
    if (!phone) return;
    void run("credential", async operation => {
      if (!canSettle(operation)) return;
      const ticket = await transport.request(phone, operation.controller.signal);
      if (canSettle(operation)) return { ticket, code: "" };
    });
  }
  function verify(expected: IdentityGateView) {
    if (!canEdit(expected) || !expected.ticket || !isIdentityPhoneCode(expected.code)) return;
    const { ticket, code } = expected;
    void run("credential", async operation => {
      if (!canSettle(operation)) return;
      const session = await transport.verify(ticket, code, operation.controller.signal);
      if (!canSettle(operation)) return;
      if (!admitSession(operation, session)) throw new IdentityClientError(502, "OPERATION_RESULT_UNKNOWN");
      return { session, enabled: true, ticket: "", code: "", phone: "" };
    });
  }
  function signOut(expected: IdentityGateView) {
    if (!confirmed(expected) || !expected.session || work) return;
    const { actorId, familyId, sessionExpiresAt } = expected.session;
    const expiry = identitySessionExpiryMilliseconds(sessionExpiresAt);
    const previous = evidence;
    void run("credential", async operation => {
      if (!canSettle(operation) || previous?.isCurrent() !== true) { conceal(operation); return; }
      conceal(operation);
      if (!canSettle(operation) || expiry === null || !lifetime.isTimeValid(expiry) || !canSettle(operation)) return;
      await transport.leave(operation.controller.signal, actorId, familyId);
      if (canSettle(operation)) return { enabled: true, ticket: "", code: "", phone: "" };
    });
  }
  const poll = setInterval(() => {
    if (interactive() && (state.session || state.enabled === null)) refresh(true);
  }, 30000);
  return {
    visible(expected: IdentityGateView): IdentityGateView {
      if (expected !== state || !interactive() || expected !== state) return emptyIdentityGate;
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
    changePhone(expected: IdentityGateView) { if (canEdit(expected)) update({ ticket: "", code: "", message: "" }); },
    requestCode, verify, signOut,
  };
}
