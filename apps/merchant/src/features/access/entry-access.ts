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
type Request = { kind: EntryOperation; controller: AbortController; deadline: HttpDeadline; timer?: ReturnType<typeof setTimeout> | undefined; silent: boolean };
function expiry(session: VerifiedIdentitySession) {
  return identitySessionExpiryMilliseconds(session.sessionExpiresAt) ?? 0;
}
export function merchantSessionRemaining(session: VerifiedIdentitySession): number {
  const now = identitySessionClock(session)();
  return Number.isFinite(now) && now >= 0 ? expiry(session) - now : -Infinity;
}
const visitAdmission = new WeakMap<object, () => boolean>();
export function merchantWorkspaceAdmitted(view: Entry) {
  const session = view.session, standing = view.standing;
  return Boolean(view.foreground && visitAdmission.get(view.visit)?.() !== false && view.enabled && !view.busy && session && standing &&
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
  return original !== null && current !== null && original.visit === current.visit && visitAdmission.get(original.visit)?.() !== false &&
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

// A binding owns a single foreground visit; the visit owns every pending
// operation and timer. Presentation evidence cannot survive retirement.
export function createMerchantEntryAccess(port: Port) {
  type Binding = { admit: () => boolean };
  type Visit = {
    token: object; binding: Binding; withdrawn: boolean;
    request?: Request | undefined; expiry?: ReturnType<typeof setTimeout> | undefined;
    periodic?: ReturnType<typeof setInterval> | undefined;
  };
  let binding: Binding | undefined;
  let visit: Visit | undefined;
  let view = initial;
  let hidden = initial;
  const listeners = new Set<() => void>();

  function platform(owner: Binding) {
    try { return binding === owner && owner.admit() && binding === owner; }
    catch { return false; }
  }
  function active(candidate = visit): candidate is Visit {
    if (!candidate || visit !== candidate || candidate.withdrawn) return false;
    if (!platform(candidate.binding)) candidate.withdrawn = true;
    return visit === candidate && !candidate.withdrawn;
  }
  function suspended(previous: Entry): Entry {
    return Object.freeze({ ...initial, visit: {}, enabled: previous.enabled, standing: previous.standing,
      entryState: previous.entryState === "unbound" ? "unbound" : "unknown" });
  }
  function store(next: Entry) {
    view = Object.freeze(next);
    hidden = view.foreground ? suspended(view) : view;
    return view;
  }
  function notify(expected: Entry) {
    if (view === expected) for (const listener of listeners) listener();
  }
  function publish(candidate: Visit, change: Partial<Entry>) {
    if (!active(candidate)) return;
    notify(store({ ...view, ...change }));
  }
  function concealment(discard = false, entryState: Entry["entryState"] = view.entryState === "unbound" ? "unbound" : "unknown"): Partial<Entry> {
    return { session: null, ...(discard ? { standing: null } : {}), entryState, standingError: false, ...emptyProof };
  }
  function clearRequestTimer(request: Request) {
    const timer = request.timer;
    request.timer = undefined;
    clearTimeout(timer);
  }
  function clearExpiry(candidate: Visit) {
    const timer = candidate.expiry;
    candidate.expiry = undefined;
    clearTimeout(timer);
  }
  function suspend(candidate = visit) {
    if (!candidate || visit !== candidate) return;
    candidate.withdrawn = true;
    visit = undefined;
    const request = candidate.request, expiry = candidate.expiry, periodic = candidate.periodic;
    candidate.request = undefined;
    candidate.expiry = undefined;
    candidate.periodic = undefined;
    const next = store(hidden);
    try {
      clearInterval(periodic);
      clearTimeout(expiry);
      if (request) clearRequestTimer(request);
    } finally {
      try { request?.controller.abort(); }
      finally { notify(next); }
    }
  }
  // A live denial may be observed before an OS event. Snapshot reads only
  // withdraw the visit's authority; platform reconciliation performs cleanup.
  function getSnapshot() {
    return view.foreground && !active() ? hidden : view;
  }
  function live(candidate: Visit) {
    if (active(candidate)) return true;
    suspend(candidate);
    return false;
  }
  function pending(candidate: Visit, request: Request) {
    return live(candidate) && candidate.request === request && !request.controller.signal.aborted;
  }
  function cancel(candidate: Visit, change: Partial<Entry>) {
    if (!live(candidate)) return undefined;
    const request = candidate.request;
    candidate.request = undefined;
    const next = store({ ...view, ...change });
    try {
      clearExpiry(candidate);
      if (request) clearRequestTimer(request);
    } finally {
      try { request?.controller.abort(); }
      finally { notify(next); }
    }
    return next;
  }
  function timeout(candidate: Visit, request: Request) {
    if (!pending(candidate, request)) return;
    const kind = request.kind;
    cancel(candidate, { ...concealment(kind === "leave" || kind === "verify"), busy: false,
      error: { kind: "operation", operation: kind, cause: new IdentityClientError(0, kind === "read" ? "OWNER_UNAVAILABLE" : "OPERATION_RESULT_UNKNOWN") } });
  }
  function check(candidate: Visit, request: Request) {
    if (!pending(candidate, request)) return false;
    const remaining = request.deadline.remaining();
    if (!pending(candidate, request)) return false;
    if (remaining <= 0) { timeout(candidate, request); return false; }
    return true;
  }
  function prepareExpiry(candidate: Visit, session: MerchantSession) {
    function elapsed() {
      if (!live(candidate) || view.session !== session) return;
      const remaining = merchantSessionRemaining(session);
      if (!live(candidate) || view.session !== session) return;
      if (remaining > 0) {
        const timer = setTimeout(elapsed, Math.min(2_147_483_647, Math.ceil(remaining)));
        if (active(candidate) && view.session === session) candidate.expiry = timer;
        else clearTimeout(timer);
        return;
      }
      const next = cancel(candidate, { ...concealment(), busy: false });
      if (next === view && live(candidate) && !candidate.request) void read(candidate);
    }
    return setTimeout(elapsed, Math.min(2_147_483_647, Math.max(0, Math.ceil(merchantSessionRemaining(session)))));
  }
  async function run(candidate: Visit, kind: EntryOperation,
    action: (signal: AbortSignal, guard: () => void) => Promise<Partial<Entry>>, silent = false,
    reconcile?: () => string | undefined) {
    if (!live(candidate) || candidate.request) return;
    const request: Request = { kind, controller: new AbortController(), deadline: createHttpDeadline(deadlineMs), silent };
    if (!live(candidate) || candidate.request) return;
    candidate.request = request;
    const guard = () => {
      if (!check(candidate, request)) throw new IdentityClientError(0, "OWNER_RESPONSE_STALE");
    };
    const timer = setTimeout(() => timeout(candidate, request), Math.ceil(request.deadline.remaining()));
    if (!pending(candidate, request)) { clearTimeout(timer); return; }
    request.timer = timer;
    if (!check(candidate, request)) return;
    publish(candidate, { busy: !silent, error: null });

    let change: Partial<Entry>;
    let succeeded = false;
    try {
      guard();
      change = await action(request.controller.signal, guard);
      guard();
      if (change.session) requireCurrent(change.session);
      succeeded = true;
    } catch (error) {
      if (!check(candidate, request)) return;
      const invalidRead = kind === "read" && error instanceof IdentityClientError &&
        (error.code === "OWNER_RESPONSE_STALE" || error.code === "OWNER_RESPONSE_INVALID");
      change = { ...(kind === "read" || kind === "leave" || uncertain(error)
        ? concealment(kind === "leave" || denied(error) || uncertain(error) || invalidRead, failedEntryState(view, error)) : {}),
        error: { kind: "operation", operation: kind, cause: error } };
    }

    // Keep the original request reserved through all retirement work. Both
    // success and refusal must pass the last foreground/deadline observation.
    clearRequestTimer(request);
    if (!check(candidate, request)) return;
    if (change.session !== undefined) {
      clearExpiry(candidate);
      if (!check(candidate, request)) return;
      if (change.session) {
        const timer = prepareExpiry(candidate, change.session);
        if (!pending(candidate, request)) { clearTimeout(timer); return; }
        candidate.expiry = timer;
      }
    }
    if (change.session && merchantSessionRemaining(change.session) <= 0) {
      if (check(candidate, request)) cancel(candidate, { ...concealment(true), busy: false,
        error: { kind: "operation", operation: kind, cause: new IdentityClientError(0, "OWNER_RESPONSE_STALE") } });
      return;
    }
    if (!check(candidate, request)) return;
    candidate.request = undefined;
    const next = store({ ...view, ...change, busy: false });
    notify(next);
    if (succeeded && reconcile && live(candidate) && view === next && !candidate.request) void read(candidate, false, reconcile());
  }
  function conceal(candidate: Visit, discard = false) {
    if (!live(candidate)) return;
    const next = store({ ...view, ...concealment(discard) });
    try { clearExpiry(candidate); }
    finally { notify(next); }
  }


  async function read(candidate: Visit, silent = false, expectedActor?: string) {
    if (!live(candidate) || candidate.request) return;
    await run(candidate, "read", async (signal, check) => {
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
        conceal(candidate, true);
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
        return { enabled: true, session: confirmed, standing: Object.freeze({ session: confirmed, value: standing }), entryState: "confirmed", standingError: false, ...emptyProof };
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
        conceal(candidate);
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

  function canAct(expected: Entry) {
    const candidate = visit;
    return candidate && live(candidate) && !candidate.request && expected === view ? candidate : undefined;
  }
  return {
    getSnapshot,
    getServerSnapshot: () => initial,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
    open(isActive: () => boolean) {
      const owner = { admit: isActive };
      binding = owner;
      suspend();
      return {
        sync() {
          if (!platform(owner)) return;
          if (visit && !active(visit)) suspend(visit);
          if (!platform(owner)) return;
          if (!visit) {
            const token = Object.freeze({});
            const candidate: Visit = { token, binding: owner, withdrawn: false };
            visit = candidate;
            visitAdmission.set(token, () => active(candidate));
            publish(candidate, { foreground: true, visit: token });
            if (!live(candidate)) return;
            const timer = setInterval(() => {
              if (live(candidate) && (view.session || view.entryState !== "confirmed")) void read(candidate, true);
            }, 30_000);
            if (!active(candidate)) { clearInterval(timer); return; }
            candidate.periodic = timer;
            void read(candidate);
          } else if (view.session || view.entryState !== "confirmed") void read(visit, true);
        },
        hide() { if (binding === owner) suspend(); },
        stop() { if (binding === owner) { binding = undefined; suspend(); } },
      };
    },
    refresh(expected: Entry) {
      const candidate = canAct(expected);
      if (!candidate) return;
      conceal(candidate);
      if (live(candidate)) void read(candidate);
    },
    setPhone(expected: Entry, phone: string) {
      const candidate = visit;
      if (candidate && live(candidate) && !candidate.request && guest(view) && expected.visit === candidate.token && !view.ticket) {
        publish(candidate, { phone, error: null });
      }
    },
    setCode(expected: Entry, code: string) {
      const candidate = visit;
      if (candidate && live(candidate) && !candidate.request && guest(view) && expected.visit === candidate.token && view.ticket && view.ticket === expected.ticket) {
        publish(candidate, { code, error: null });
      }
    },
    editPhone(expected: Entry) {
      const candidate = canAct(expected);
      if (candidate && guest(view)) publish(candidate, { ticket: "", code: "", error: null });
    },
    requestCode(expected: Entry) {
      const candidate = canAct(expected);
      if (!candidate || !guest(view)) return;
      const phone = normalizeYemeniMobile(view.phone);
      if (!phone) { publish(candidate, { error: { kind: "input", field: "phone" } }); return; }
      void run(candidate, "request", async signal => ({ ticket: await port.requestCode(phone, signal), code: "" }));
    },
    verify(expected: Entry) {
      const candidate = canAct(expected);
      if (!candidate || !guest(view) || !view.ticket) return;
      if (!isIdentityPhoneCode(view.code)) { publish(candidate, { error: { kind: "input", field: "code" } }); return; }
      let actor: string | undefined;
      void run(candidate, "verify", async (signal, guard) => {
        const received = await port.verify(expected.ticket, expected.code, signal);
        guard();
        try { actor = verified(received).actorId; }
        catch { throw new IdentityClientError(502, "PHONE_CHALLENGE_CONSUMED"); }
        return { session: null, standing: null, entryState: "unknown", ...emptyProof };
      }, false, () => actor);
    },
    signOut(expected: Entry) {
      const candidate = visit;
      if (!candidate || !live(candidate) || expected !== view) return;
      const actor = view.session?.actorId ?? null;
      const familyId = view.session?.familyId;
      if (actor === null ? !merchantInstalledRecoveryAvailable(view) : view.enabled !== true) return;
      if (view.session && merchantSessionRemaining(view.session) <= 0) {
        const next = cancel(candidate, { ...concealment(), busy: false });
        if (next === view && live(candidate) && !candidate.request) void read(candidate);
        return;
      }
      if (candidate.request && !candidate.request.silent) return;
      const next = cancel(candidate, { ...concealment(true), busy: false });
      if (next !== view || !live(candidate) || candidate.request) return;
      void run(candidate, "leave", async signal => {
        await port.leave(signal, actor, familyId);
        return { session: null, standing: null, entryState: "unknown", ...emptyProof };
      }, false, () => undefined);
    },
  };
}
