import { DshPublicError, type MerchantDSHStanding, MerchantStandingError, standingFrom } from "@bthwani/dsh";
import { createHttpDeadline, type HttpDeadline } from "@bthwani/http-json";
import { type BrowserIdentitySession, constrainIdentitySessionLifetime, createIdentityExpiryClock, IdentityClientError, identitySessionClock, identitySessionExpiryMilliseconds, isIdentityPhoneCode, normalizeYemeniMobile, parseBrowserIdentitySession, parseVerifiedIdentitySession, type VerifiedIdentitySession } from "@bthwani/identity";
import type { readAdmission, readMerchantStanding, requestAdmissionCode, signOutOfAdmission, submitAdmissionCode } from "./admission-transport";

type Port = Readonly<{
  read: typeof readAdmission;
  standing: typeof readMerchantStanding;
  requestCode: typeof requestAdmissionCode;
  verify: typeof submitAdmissionCode;
  leave: typeof signOutOfAdmission;
}>;
export type MerchantSession = Readonly<VerifiedIdentitySession & { familyId?: string }>;
// Bind the caller to its currently admitted Merchant session before constructing an owner client.
export function requireMerchantBrowserSession(actorId: string, session?: MerchantSession, failure: () => Error = () => new DshPublicError(401, "UNAUTHENTICATED")): BrowserIdentitySession {
  let admitted: BrowserIdentitySession;
  try { admitted = parseBrowserIdentitySession(session); }
  catch { throw failure(); }
  if (admitted.actorId !== actorId || admitted.role !== "merchant") throw failure();
  return admitted;
}
type Standing = Readonly<{ session: MerchantSession; value: MerchantDSHStanding }>;
type EntryOperation = "read" | "request" | "verify" | "leave";
type EntryFailure = Readonly<{ kind: "input"; field: "phone" | "code" }> |
  Readonly<{ kind: "operation"; operation: EntryOperation; cause: unknown }>;
export type Entry = Readonly<{
  foreground: boolean; visit: object; enabled: boolean | null; session: MerchantSession | null;
  standing: Standing | null; busy: boolean; entryState: "confirmed" | "unknown" | "recoverable" | "unbound";
  error: EntryFailure | null; standingError: boolean; phone: string; ticket: string; code: string;
}>;
const emptyProof = { phone: "", ticket: "", code: "" };
const initial: Entry = Object.freeze({
  foreground: false, visit: {}, enabled: null, session: null, standing: null, busy: false,
  entryState: "confirmed", error: null, standingError: false, ...emptyProof,
});
const deadlineMs = 20_000;
type Request = { controller: AbortController; deadline: HttpDeadline; timer: ReturnType<typeof setTimeout>; silent: boolean };
function expiry(session: VerifiedIdentitySession) {
  return identitySessionExpiryMilliseconds(session.sessionExpiresAt) ?? 0;
}
export function merchantSessionRemaining(session: VerifiedIdentitySession): number {
  const now = identitySessionClock(session)();
  return Number.isFinite(now) && now >= 0 ? expiry(session) - now : -Infinity;
}
export function merchantWorkspaceAdmitted(view: Entry) {
  const session = view.session, standing = view.standing;
  return Boolean(view.foreground && view.enabled && !view.busy && session && standing &&
    session.role === "merchant" && merchantSessionRemaining(session) > 0 &&
    standing.session === session && standing.value.actorId === session.actorId);
}
export type MerchantWorkspaceAccess = Pick<ReturnType<typeof createMerchantEntryAccess>, "getSnapshot" | "subscribe">;

function requireCurrent(session: VerifiedIdentitySession) {
  if (session.role !== "merchant") throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
  if (merchantSessionRemaining(session) <= 0) throw new IdentityClientError(0, "OWNER_RESPONSE_STALE");
}
function sameMerchantFamily(left: MerchantSession, right: MerchantSession) {
  return left.actorId === right.actorId && left.familyId === right.familyId;
}

// A Store presentation belongs to the original admitted workspace visit.
// Same-actor renewal can retain the visit, but cannot extend its evidence.
// This is a presentation scope, not DSH authorization or another session owner.
export type MerchantActorVisit = Readonly<{ visit: object; session: MerchantSession }>;
export function merchantActorVisit(view: Entry, actorId: string): MerchantActorVisit | null {
  return merchantWorkspaceAdmitted(view) && view.session?.actorId === actorId
    ? { visit: view.visit, session: view.session } : null;
}
export function sameMerchantActorVisit(original: MerchantActorVisit | null, current: MerchantActorVisit | null): boolean {
  return original !== null && current !== null && original.visit === current.visit &&
    sameMerchantFamily(original.session, current.session) && merchantSessionRemaining(original.session) > 0;
}
export type MerchantStoreVisit = MerchantActorVisit & Readonly<{ store: MerchantDSHStanding["stores"][number] }>;
export function merchantStoreVisit(view: Entry, actorId: string, storeId: string): MerchantStoreVisit | null {
  const admitted = merchantActorVisit(view, actorId);
  if (!admitted) return null;
  const store = view.standing?.value.stores.find(item => item.id === storeId);
  return store ? { ...admitted, store } : null;
}
export function sameMerchantStoreVisit(original: MerchantStoreVisit | null, current: MerchantStoreVisit | null): boolean {
  return original !== null && current !== null && original.store.id === current.store.id &&
    sameMerchantActorVisit(original, current);
}

// Merchant owns only the presentation projection and its family binding.
// Identity owns all deadline intersection and observation-clock semantics.
function settlePresentation(session: MerchantSession, bound: Pick<VerifiedIdentitySession, "sessionExpiresAt">): MerchantSession {
  try {
    const { actorId, role, sessionExpiresAt, familyId } = session;
    const principal = familyId === undefined ? session : parseVerifiedIdentitySession({ actorId, role, sessionExpiresAt }, identitySessionClock(session));
    const settled = constrainIdentitySessionLifetime(principal, bound);
    return familyId === undefined ? settled : parseBrowserIdentitySession({ ...settled, familyId }, identitySessionClock(settled));
  } catch {
    throw new IdentityClientError(0, "OWNER_RESPONSE_STALE");
  }
}
function observedBound(sessionExpiresAt: string, now: () => number) {
  const bound = Object.freeze({ sessionExpiresAt });
  identitySessionClock(bound, now);
  return bound;
}
function verified(value: unknown, now = createIdentityExpiryClock()): MerchantSession {
  const session = value && typeof value === "object" && "familyId" in value
    ? parseBrowserIdentitySession(value, now)
    : parseVerifiedIdentitySession(value, now);
  requireCurrent(session);
  return settlePresentation(session, observedBound(session.sessionExpiresAt, now));
}
function denied(error: unknown) {
  return error instanceof IdentityClientError && (error.status === 401 || error.status === 403);
}
function uncertain(error: unknown) {
  return error instanceof IdentityClientError &&
    ["OPERATION_RESULT_UNKNOWN", "PHONE_CHALLENGE_CONSUMED", "SIGN_OUT_REQUIRED", "MERCHANT_CONTEXT_CHANGED", "SESSION_CONTEXT_CHANGED", "SESSION_BINDING_UNVERIFIED"].includes(error.code);
}
export function merchantInstalledRecoveryAvailable(view: Entry) {
  return !view.session && view.enabled !== false &&
    (view.entryState === "recoverable" || (view.entryState === "unknown" && view.enabled === true));
}
function failedEntryState(view: Entry, error: unknown): Entry["entryState"] {
  if (error instanceof IdentityClientError) {
    if (error.code === "SESSION_BINDING_UNVERIFIED") return "unbound";
    if (error.code === "SIGN_OUT_REQUIRED") return "recoverable";
  }
  return view.entryState === "unbound" ? "unbound" : "unknown";
}
function guest(view: Entry) {
  return view.foreground && view.enabled === true && !view.session && view.entryState === "confirmed";
}

export function merchantEntryErrorMessage(error: Entry["error"]): string {
  if (!error) return "";
  if (error.kind === "input") return error.field === "phone"
    ? "أدخل رقم هاتف يمنيًا صالحًا."
    : "أدخل رمز التحقق المكوّن من ستة أرقام.";
  const { cause, operation } = error;
  if (cause instanceof IdentityClientError) {
    switch (cause.code) {
      case "PHONE_CHALLENGE_CONSUMED": return "انتهت صلاحية محاولة التحقق. أعد التحقق من الجلسة قبل طلب رمز جديد.";
      case "PHONE_CHALLENGE_LIMIT": return cause.retryAfterSeconds === undefined
        ? "انتظر قليلًا قبل طلب رمز آخر."
        : `يمكنك طلب رمز جديد بعد ${cause.retryAfterSeconds} ثانية.`;
      case "UNAUTHORIZED": return operation === "verify"
        ? "الرمز غير صالح أو انتهت محاولاته. تحقّق منه أو اطلب رمزًا جديدًا."
        : "تعذّر تأكيد صلاحية الجلسة. أعد التحقق من تسجيل الدخول.";
      case "MERCHANT_NOT_ACTIVE": return "دخول التاجر غير متاح لهذا الحساب. تواصل مع الدعم.";
      case "SESSION_BINDING_UNVERIFIED": return "تعذّر إثبات ارتباط الجلسة المحفوظة بخدمة الهوية الحالية.";
      case "SIGN_OUT_REQUIRED": return "توجد جلسة سابقة غير مكتملة. استردّها قبل بدء دخول جديد.";
      case "MERCHANT_CONTEXT_CHANGED": return "تغيّر سياق الحساب؛ أعد التحقق من الجلسة قبل إغلاقها.";
      case "INVALID_REQUEST": return operation === "request" ? "تحقّق من رقم الهاتف وأعد المحاولة."
        : operation === "verify" ? "تحقّق من رمز التحقق وأعد المحاولة."
        : "تعذّر قبول طلب الجلسة. أعد التحقق من تسجيل الدخول.";
      case "OWNER_RESPONSE_STALE": return "انتهت صلاحية التحقق؛ أعد التحقق من الجلسة.";
      case "OPERATION_RESULT_UNKNOWN": return "تعذّر تأكيد النتيجة. أعد التحقق من حالة الدخول قبل تكرار العملية.";
    }
  }
  return "تعذّر إتمام عملية تسجيل الدخول. حاول مجددًا.";
}

// Own only route presentation and ephemeral proof. The existing admission
// transport owns serialization, credentials, recovery and Identity effects.
export function createMerchantEntryAccess(port: Port) {
  let view = initial;
  const listeners = new Set<() => void>();
  let scope: object | undefined;
  let interactive = () => false;
  let current: Request | undefined;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  let periodic: ReturnType<typeof setInterval> | undefined;
  function publish(change: Partial<Entry>) {
    view = Object.freeze({ ...view, ...change });
    for (const notify of listeners) notify();
  }
  function active() { return Boolean(scope) && interactive() && view.foreground; }
  function currentVisit(visit: object) { return active() && view.visit === visit; }
  function retire(request: Request, abort = false) {
    if (current !== request) return false;
    current = undefined;
    clearTimeout(request.timer);
    if (abort) request.controller.abort();
    return true;
  }
  function clearExpiry() { clearTimeout(expiryTimer); expiryTimer = undefined; }
  function conceal(discard = false, entryState: Entry["entryState"] = view.entryState === "unbound" ? "unbound" : "unknown") {
    clearExpiry();
    publish({ session: null, ...(discard ? { standing: null } : {}), entryState, standingError: false, ...emptyProof });
  }
  function suspend() {
    if (current) retire(current, true);
    clearExpiry();
    clearInterval(periodic);
    periodic = undefined;
    // Same-actor pending owner work can remain mounted but is never visible
    // until a fresh Identity and DSH admission. Do not lose its recovery ID.
    publish({ ...initial, visit: {}, enabled: view.enabled, standing: view.standing, entryState: view.entryState === "unbound" ? "unbound" : "unknown" });
  }
  function timeout(request: Request, kind: EntryOperation) {
    if (!retire(request, true)) return;
    const visit = view.visit;
    conceal(kind === "leave" || kind === "verify");
    if (currentVisit(visit)) publish({ busy: false, error: { kind: "operation", operation: kind, cause: new IdentityClientError(0, kind === "read" ? "OWNER_UNAVAILABLE" : "OPERATION_RESULT_UNKNOWN") } });
  }
  async function run(kind: EntryOperation,
    action: (signal: AbortSignal, check: () => void) => Promise<Partial<Entry>>, silent = false,
    reconcile?: () => string | undefined) {
    if (!active() || current) return;
    const visit = view.visit;
    const controller = new AbortController();
    const deadline = createHttpDeadline(deadlineMs);
    const request: Request = { controller, deadline, silent,
      timer: setTimeout(() => timeout(request, kind), Math.ceil(deadline.remaining())) };
    current = request;
    function check() {
      if (current !== request || !active()) throw new IdentityClientError(0, "OWNER_RESPONSE_STALE");
      if (request.deadline.remaining() <= 0) timeout(request, kind);
      controller.signal.throwIfAborted();
    }
    publish({ busy: !silent, error: null });
    try {
      check();
      const change = await action(controller.signal, check);
      check();
      // Both successful and unavailable Store projections can carry Identity
      // evidence. Admit that evidence once, at the presentation handoff.
      if (change.session) requireCurrent(change.session);
      if (!retire(request)) return;
      if (change.session) arm(change.session);
      else if (change.session === null) clearExpiry();
      publish({ ...change, busy: false });
      if (reconcile && currentVisit(visit) && !current) void read(false, reconcile());
    } catch (error) {
      if (current !== request) return;
      if (request.deadline.remaining() <= 0) { timeout(request, kind); return; }
      if (!retire(request)) return;
      if (kind === "read" || kind === "leave" || uncertain(error)) {
        const invalidRead = kind === "read" && error instanceof IdentityClientError &&
          (error.code === "OWNER_RESPONSE_STALE" || error.code === "OWNER_RESPONSE_INVALID");
        conceal(kind === "leave" || denied(error) || uncertain(error) || invalidRead, failedEntryState(view, error));
      }
      if (currentVisit(visit)) publish({ error: { kind: "operation", operation: kind, cause: error }, busy: false });
    }
  }
  function arm(session: VerifiedIdentitySession) {
    clearExpiry();
    function elapsed() {
      if (!active() || view.session !== session) return;
      const remaining = merchantSessionRemaining(session);
      if (remaining > 0) {
        expiryTimer = setTimeout(elapsed, Math.min(2_147_483_647, Math.ceil(remaining)));
        return;
      }
      if (current) retire(current, true);
      const visit = view.visit;
      conceal();
      if (currentVisit(visit)) void read();
    }
    expiryTimer = setTimeout(elapsed, Math.min(2_147_483_647, Math.max(0, Math.ceil(merchantSessionRemaining(session)))));
  }
  async function read(silent = false, expectedActor?: string) {
    if (!active() || current) return;
    await run("read", async (signal, check) => {
      const now = createIdentityExpiryClock();
      const result = await port.read(signal);
      check();
      const session = result.session ? verified(result.session, now) : null;
      if (session && !result.enabled) throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
      if (expectedActor !== undefined && session?.actorId !== expectedActor) {
        throw new IdentityClientError(409, "MERCHANT_CONTEXT_CHANGED");
      }
      if (!session) {
        return { enabled: result.enabled, session: null, standing: null, entryState: "confirmed", standingError: false,
          ...(result.enabled ? {} : emptyProof) };
      }
      // Withdraw old evidence as soon as Identity proves a changed actor,
      // even if the subsequent DSH projection stalls.
      if ((view.session && !sameMerchantFamily(view.session, session)) ||
          (view.standing && !sameMerchantFamily(view.standing.session, session))) {
        conceal(true);
        check();
      }
      try {
        const receipt = await port.standing(signal, session.actorId, session);
        check();
        const standing = standingFrom(receipt.value);
        if (standing.actorId !== session.actorId) throw new MerchantStandingError(502, "OWNER_RESPONSE_INVALID");
        if (!Number.isSafeInteger(receipt.expiresAt) || receipt.expiresAt <= 0) throw new IdentityClientError(0, "OWNER_RESPONSE_STALE");
        const deadline = Math.min(expiry(session), receipt.expiresAt);
        const bound = observedBound(deadline === expiry(session) ? session.sessionExpiresAt : new Date(deadline).toISOString(), now);
        const confirmed = settlePresentation(session, bound);
        requireCurrent(confirmed);
        return { enabled: true, session: confirmed, standing: { session: confirmed, value: standing }, entryState: "confirmed", standingError: false, ...emptyProof };
      } catch (error) {
        check();
        // The joined read may fail at Identity, DSH, or its final context
        // check. Only a contracted Store refusal is independently attributable
        // to DSH; an ambiguous failure does not prove the earlier role is live.
        if (error instanceof IdentityClientError) throw error;
        if (error instanceof DshPublicError || error instanceof MerchantStandingError) {
          if (error.code === "MERCHANT_CONTEXT_CHANGED") throw new IdentityClientError(409, error.code);
          if (error.code === "OWNER_RESPONSE_STALE") throw new IdentityClientError(0, error.code);
        }
        requireCurrent(session);
        if (error instanceof MerchantStandingError && error.code === "STORE_ACCESS_DENIED" &&
            (error.status === 401 || error.status === 403)) {
          return { enabled: true, session, standing: null, entryState: "confirmed", standingError: true, ...emptyProof };
        }
        conceal();
        check();
        const observed = await port.read(signal);
        check();
        if (!observed.enabled || !observed.session) throw new IdentityClientError(409, "MERCHANT_CONTEXT_CHANGED");
        const latest = verified(observed.session, now);
        if (!sameMerchantFamily(latest, session)) throw new IdentityClientError(409, "MERCHANT_CONTEXT_CHANGED");
        // A later proof cannot extend the lifetime of the original read.
        const confirmed = settlePresentation(session, latest);
        return { enabled: true, session: confirmed, entryState: "confirmed", standingError: true, ...emptyProof };
      }
    }, silent);
  }
  function canAct(expected: Entry) { return active() && !current && expected === view; }
  return {
    getSnapshot: () => view,
    getServerSnapshot: () => initial,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
    open(isActive: () => boolean) {
      suspend();
      const token = {};
      scope = token;
      interactive = isActive;
      return {
        sync() {
          if (scope !== token || !isActive()) return;
          if (!view.foreground) {
            publish({ foreground: true, visit: {} });
            if (scope !== token || !active()) return;
            periodic = setInterval(() => {
              if (view.session || view.entryState !== "confirmed") void read(true);
            }, 30_000);
            void read();
          } else if (view.session || view.entryState !== "confirmed") void read(true);
        },
        hide() { if (scope === token) suspend(); },
        stop() { if (scope === token) { scope = undefined; suspend(); } },
      };
    },
    refresh(expected: Entry) {
      if (!canAct(expected)) return;
      conceal();
      if (currentVisit(expected.visit)) void read();
    },
    setPhone(expected: Entry, phone: string) {
      if (active() && !current && guest(view) && expected.visit === view.visit && !view.ticket) publish({ phone, error: null });
    },
    setCode(expected: Entry, code: string) {
      if (active() && !current && guest(view) && expected.visit === view.visit && view.ticket && view.ticket === expected.ticket) publish({ code, error: null });
    },
    editPhone(expected: Entry) {
      if (canAct(expected) && guest(view)) publish({ ticket: "", code: "", error: null });
    },
    requestCode(expected: Entry) {
      if (!canAct(expected) || !guest(view)) return;
      const phone = normalizeYemeniMobile(view.phone);
      if (!phone) { publish({ error: { kind: "input", field: "phone" } }); return; }
      void run("request", async signal => ({ ticket: await port.requestCode(phone, signal), code: "" }));
    },
    verify(expected: Entry) {
      if (!canAct(expected) || !guest(view) || !view.ticket) return;
      if (!isIdentityPhoneCode(view.code)) { publish({ error: { kind: "input", field: "code" } }); return; }
      let actor: string | undefined;
      void run("verify", async (signal, check) => {
        const received = await port.verify(expected.ticket, expected.code, signal);
        check();
        try { actor = verified(received).actorId; }
        catch { throw new IdentityClientError(502, "PHONE_CHALLENGE_CONSUMED"); }
        return { session: null, standing: null, entryState: "unknown", ...emptyProof };
      }, false, () => actor);
    },
    signOut(expected: Entry) {
      if (!active() || expected !== view) return;
      const actor = view.session?.actorId ?? null;
      const familyId = view.session?.familyId;
      if (actor === null ? !merchantInstalledRecoveryAvailable(view) : view.enabled !== true) return;
      if (view.session && merchantSessionRemaining(view.session) <= 0) { if (current) retire(current, true); conceal(); if (currentVisit(expected.visit)) void read(); return; }
      if (current && !current.silent) return;
      if (current) retire(current, true);
      conceal(true);
      if (!currentVisit(expected.visit)) return;
      void run("leave", async signal => {
        await port.leave(signal, actor, familyId);
        return { session: null, standing: null, entryState: "unknown", ...emptyProof };
      }, false, () => undefined);
    },
  };
}
