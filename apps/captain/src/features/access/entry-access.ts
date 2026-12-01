import { CaptainStandingError, captainStandingFrom } from "@bthwani/dsh";
import { IdentityClientError, identitySessionExpiryMilliseconds, normalizeYemeniMobile } from "@bthwani/identity";
import type {
  leaveCaptainAdmission, readCaptainAdmission, requestCaptainPhoneCode, verifyCaptainCode,
} from "./admission-transport";
import { hasActiveCaptainSession } from "./captain-session.ts";

type Admission = Awaited<ReturnType<typeof readCaptainAdmission>>;
type Port = Readonly<{
  read: typeof readCaptainAdmission;
  requestCode: typeof requestCaptainPhoneCode;
  verify: typeof verifyCaptainCode;
  leave: typeof leaveCaptainAdmission;
}>;
export type EntryAccess = Readonly<{
  admission: Admission | null;
  busy: boolean;
  error: unknown;
  phone: string;
  ticket: string;
  code: string;
  pending: boolean;
}>;
const initial: EntryAccess = Object.freeze({
  admission: null, busy: false, error: null, phone: "", ticket: "", code: "", pending: false,
});
const disabled: EntryAccess = Object.freeze({
  ...initial, admission: Object.freeze({ enabled: false, standingReady: false, recoveryRequired: false, session: null }),
});
type Request = { controller: AbortController; deadline: ReturnType<typeof setTimeout> };

// Entry owns only the presentation lifetime and the unsubmitted phone form.
// The admission owner still owns credential storage, Identity and DSH effects.
export function createCaptainEntryAccess(port: Port, native: boolean) {
  let snapshot = native ? initial : disabled;
  const listeners = new Set<() => void>();
  let active = false;
  let scope: object | undefined;
  let current: Request | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let periodic: ReturnType<typeof setInterval> | undefined;
  function publish(next: EntryAccess) {
    if (snapshot === next) return;
    snapshot = Object.freeze(next);
    for (const notify of listeners) notify();
  }
  function update(change: Partial<EntryAccess>) {
    publish({ ...snapshot, ...change });
  }
  function retire(request: Request, abort = false) {
    if (current !== request) return false;
    current = undefined;
    clearTimeout(request.deadline);
    if (abort) request.controller.abort();
    return true;
  }
  function clearExpiry() {
    clearTimeout(expiry);
    expiry = undefined;
  }
  function isGuest(value: EntryAccess) {
    return value.admission?.enabled &&
      !value.admission.recoveryRequired && value.admission.session === null;
  }
  function verified(value: Admission) {
    if (!value.session) return null;
    if (!value.enabled || !value.standingReady || value.recoveryRequired ||
      !hasActiveCaptainSession(value.session)) throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
    captainStandingFrom(value.standing, value.session.actorId);
    const at = identitySessionExpiryMilliseconds(value.session.sessionExpiresAt);
    if (at === null || at <= Date.now()) throw new IdentityClientError(401, "UNAUTHORIZED");
    return at;
  }
  function consumed(error: unknown) {
    return error instanceof IdentityClientError &&
      ["PHONE_CHALLENGE_CONSUMED", "OPERATION_RESULT_UNKNOWN", "SIGN_OUT_REQUIRED"].includes(error.code) ||
      error instanceof CaptainStandingError &&
      ["CAPTAIN_NOT_ELIGIBLE", "OPERATION_RESULT_UNKNOWN"].includes(error.code);
  }
  async function run(kind: "read" | "request" | "verify" | "leave",
    action: (signal: AbortSignal) => Promise<Partial<EntryAccess>>, withdraw = false, reconcile?: () => string | undefined) {
    if (!active || current) return;
    const controller = new AbortController();
    const request: Request = { controller, deadline: setTimeout(() => {
      if (!retire(request, true)) return;
      clearExpiry();
      publish({ ...initial, error: new IdentityClientError(0,
        kind === "read" ? "OWNER_UNAVAILABLE" : "OPERATION_RESULT_UNKNOWN") });
    }, 20_000) };
    current = request;
    if (withdraw) clearExpiry();
    update({ busy: true, error: null, ...(withdraw ? { admission: null } : {}) });
    try {
      const change = await action(controller.signal);
      if (!retire(request)) return;
      update({ ...change, busy: false });
      if (reconcile && !snapshot.admission) void read(reconcile());
    } catch (error) {
      if (!retire(request)) return;
      if (kind === "read" || kind === "leave" || consumed(error)) {
        clearExpiry();
        update({ admission: null, ticket: "", code: "", pending: false, busy: false, error });
      } else {
        update({ busy: false, error });
      }
    }
  }
  async function read(expectedActor?: string) {
    if (!active || current) return;
    await run("read", async signal => {
      const observed = await port.read(signal);
      // The route may have lost focus while the owner was resolving.
      if (signal.aborted) return {};
      const at = verified(observed);
      if (expectedActor !== undefined && observed.session?.actorId !== expectedActor) {
        throw new IdentityClientError(409, "CAPTAIN_CONTEXT_CHANGED");
      }
      const admission = Object.freeze({ ...observed,
        session: observed.session ? Object.freeze({ ...observed.session }) : null,
        ...(observed.standing ? { standing: Object.freeze({ ...observed.standing }) } : {}),
      });
      if (at !== null) {
        expiry = setTimeout(() => {
          if (active && snapshot.admission === admission) void read();
        }, Math.min(2_147_483_647, Math.max(0, at - Date.now())));
      }
      return admission.session || admission.recoveryRequired || !admission.enabled
        ? { admission, phone: "", ticket: "", code: "", pending: false }
        : { admission };
    }, true);
  }
  function suspend() {
    active = false;
    if (current) retire(current, true);
    clearExpiry();
    clearInterval(periodic);
    periodic = undefined;
    // A phone proof belongs to the focused visit, never a later actor or route.
    publish(native ? initial : disabled);
  }
  function activate() {
    if (!native) return;
    active = true;
    void read();
    periodic = setInterval(() => {
      if (snapshot.admission?.session || (!snapshot.admission && !snapshot.error)) void read();
    }, 30_000);
  }
  function canAct(expected: EntryAccess) {
    return active && !current && snapshot === expected;
  }
  return {
    getSnapshot: () => snapshot,
    getServerSnapshot: () => native ? initial : disabled,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
    focus(interactive: boolean) {
      suspend();
      const token = {};
      scope = token;
      if (interactive) activate();
      return {
        setActive(next: boolean) {
          if (scope !== token || next === active) return;
          if (next) activate();
          else suspend();
        },
        dispose() {
          if (scope !== token) return;
          scope = undefined;
          suspend();
        },
      };
    },
    refresh(expected: EntryAccess) {
      if (canAct(expected)) void read();
    },
    setPhone(expected: EntryAccess, value: string) {
      if (active && !current && isGuest(snapshot) && snapshot.admission === expected.admission && !snapshot.ticket) update({ phone: value });
    },
    setCode(expected: EntryAccess, value: string) {
      if (active && !current && isGuest(snapshot) && snapshot.admission === expected.admission &&
        snapshot.ticket && snapshot.ticket === expected.ticket) update({ code: value });
    },
    editPhone(expected: EntryAccess) {
      if (canAct(expected) && isGuest(expected) && expected.ticket) update({ ticket: "", code: "" });
    },
    requestCode(expected: EntryAccess) {
      if (!canAct(expected) || !isGuest(expected) || !expected.admission?.standingReady || expected.ticket) return;
      const phone = normalizeYemeniMobile(expected.phone);
      if (!phone) return;
      void run("request", async signal => ({
        ticket: await port.requestCode(phone, signal), code: "", pending: false,
      }));
    },
    verify(expected: EntryAccess) {
      if (!canAct(expected) || !isGuest(expected) || !expected.admission?.standingReady || !expected.ticket || !/^\d{6}$/.test(expected.code)) return;
      let actor: string | undefined;
      void run("verify", async signal => {
        const result = await port.verify(expected.ticket, expected.code, signal);
        if (result.state === "pending") return { ticket: "", code: "", pending: true };
        if (!hasActiveCaptainSession(result.session)) {
          throw new IdentityClientError(502, "PHONE_CHALLENGE_CONSUMED");
        }
        actor = result.session.actorId;
        // Admission has issued a session, but only the next complete owner
        // read may publish its current Identity and DSH standing together.
        return initial;
      }, false, () => actor);
    },
    signOut(expected: EntryAccess) {
      if (!canAct(expected) || !expected.admission?.enabled) return;
      const session = expected.admission.session;
      if (session && !hasActiveCaptainSession(session)) {
        void read();
        return;
      }
      if (!session && !expected.admission.recoveryRequired) return;
      // The verified action is actor-bound. Only explicit recovery, presented
      // after a fresh owner read, may retire an unidentified installed context.
      void run("leave", async signal => {
        await port.leave(signal, session?.actorId);
        return initial;
      }, true, () => undefined);
    },
  };
}
