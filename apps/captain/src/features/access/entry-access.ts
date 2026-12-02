import { CaptainStandingError, captainStandingFrom } from "@bthwani/dsh";
import { IdentityClientError, identitySessionExpiryMilliseconds, normalizeYemeniMobile } from "@bthwani/identity";
import { createCaptainAccessLifetime } from "./access-lifetime.ts";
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
type Outcome = { change: Partial<EntryAccess>; expiresAt?: number; reconcile?: { actor?: string } };

// Entry owns the unsubmitted phone form and presentation, not credentials.
export function createCaptainEntryAccess(port: Port, native: boolean) {
  let snapshot = native ? initial : disabled;
  const listeners = new Set<() => void>();
  const lifetime = createCaptainAccessLifetime(native, () => publish(native ? initial : disabled), visit => {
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
    return at !== null && at > Date.now();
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

  function run(visit: object, kind: "read" | "request" | "verify" | "leave",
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
          void read(visit, reconcile.actor, true);
          return;
        }
        const next = { ...snapshot, ...change, busy: false };
        if (expiresAt !== undefined) {
          if (expiresAt <= Date.now()) {
            publish({ ...initial, error: new IdentityClientError(401, "UNAUTHORIZED") });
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
          update({ admission: null, ticket: "", code: "", pending: false, busy: false, error });
        } else {
          update({ busy: false, error });
        }
      },
      timeoutReached() {
        lifetime.clearExpiry();
        publish({ ...initial, error: new IdentityClientError(0,
          kind === "read" ? "OWNER_UNAVAILABLE" : "OPERATION_RESULT_UNKNOWN") });
      },
    });
  }
  function read(visit: object, expectedActor?: string, resetForm = false) {
    return run(visit, "read", async signal => {
      const observed = await port.read(signal);
      signal.throwIfAborted();
      const at = verified(observed);
      if (expectedActor !== undefined && observed.session?.actorId !== expectedActor) {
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
    getServerSnapshot: () => native ? initial : disabled,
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
      if (lifetime.capture() && !lifetime.busy() && isGuest(snapshot) && snapshot.admission === expected.admission && !snapshot.ticket) update({ phone: value });
    },
    setCode(expected: EntryAccess, value: string) {
      if (lifetime.capture() && !lifetime.busy() && isGuest(snapshot) && snapshot.admission === expected.admission &&
        snapshot.ticket && snapshot.ticket === expected.ticket) update({ code: value });
    },
    editPhone(expected: EntryAccess) {
      if (canAct(expected) && isGuest(expected) && expected.ticket) update({ ticket: "", code: "" });
    },
    requestCode(expected: EntryAccess) {
      const visit = canAct(expected);
      if (!visit || !isGuest(expected) || !expected.admission?.standingReady || expected.ticket) return;
      const phone = normalizeYemeniMobile(expected.phone);
      if (!phone) return;
      void run(visit, "request", async signal => ({ change: {
        ticket: await port.requestCode(phone, signal), code: "", pending: false,
      } }));
    },
    verify(expected: EntryAccess) {
      const visit = canAct(expected);
      if (!visit || !isGuest(expected) || !expected.admission?.standingReady || !expected.ticket || !/^\d{6}$/.test(expected.code)) return;
      void run(visit, "verify", async signal => {
        const result = await port.verify(expected.ticket, expected.code, signal);
        if (result.state === "pending") return { change: { ticket: "", code: "", pending: true } };
        if (!hasActiveCaptainSession(result.session)) {
          throw new IdentityClientError(502, "PHONE_CHALLENGE_CONSUMED");
        }
        // Only a fresh, matching-actor owner read may publish admission.
        return { change: initial, reconcile: { actor: result.session.actorId } };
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
        await port.leave(signal, session?.actorId);
        return { change: initial, reconcile: {} };
      }, true);
    },
  };
}
