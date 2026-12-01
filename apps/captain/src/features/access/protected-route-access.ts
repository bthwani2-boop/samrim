import { type CaptainStanding, captainStandingFrom } from "@bthwani/dsh";
import { identitySessionExpiryMilliseconds } from "@bthwani/identity";
import type { leaveCaptainAdmission, readCaptainAdmission } from "./admission-transport";
import { type CaptainSessionView, hasActiveCaptainSession } from "./captain-session.ts";

type Verified = Readonly<{ kind: "allowed"; session: CaptainSessionView; standing: CaptainStanding; expiresAt: number }>;
export type CaptainRouteAccess = Verified | Readonly<{
  kind: "checking" | "denied" | "unavailable" | "signing-out" | "sign-out-unconfirmed";
}>;
type Port = Readonly<{ read: typeof readCaptainAdmission; leave: typeof leaveCaptainAdmission }>;
type Request = { controller: AbortController; deadline: ReturnType<typeof setTimeout> };
const initial = Object.freeze({ kind: "checking" } as const);

/** Presentation lifetime only. Identity and DSH remain the authorization owners. */
export function createCaptainProtectedAccess(port: Port) {
  let snapshot: CaptainRouteAccess = initial;
  const listeners = new Set<() => void>();
  let active = false;
  let current: Request | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let periodic: ReturnType<typeof setInterval> | undefined;
  let pendingActor: string | undefined;
  let scope: object | undefined;

  function publish(next: CaptainRouteAccess) {
    if (snapshot.kind === next.kind && next.kind !== "allowed") return;
    snapshot = Object.freeze(next);
    for (const notify of listeners) notify();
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

  function begin(timeout: number, failure: "unavailable" | "sign-out-unconfirmed") {
    const controller = new AbortController();
    const request: Request = { controller, deadline: setTimeout(() => {
      if (!retire(request, true)) return;
      clearExpiry();
      publish({ kind: failure });
    }, timeout) };
    current = request;
    return request;
  }

  function scheduleExpiry(grant: Verified) {
    clearExpiry();
    expiry = setTimeout(() => {
      if (!active || snapshot !== grant) return;
      if (grant.expiresAt > Date.now()) {
        scheduleExpiry(grant);
        return;
      }
      publish(initial);
      void check();
    }, Math.min(2_147_483_647, Math.max(0, grant.expiresAt - Date.now())));
  }

  async function check() {
    if (!active || pendingActor !== undefined || current || snapshot.kind === "denied") return;
    if (snapshot.kind !== "allowed" || snapshot.expiresAt <= Date.now()) {
      clearExpiry();
      publish(initial);
    }
    const request = begin(20_000, "unavailable");
    try {
      const result = await port.read(request.controller.signal);
      if (current !== request) return;
      const session = result.session;
      const expiresAt = session && identitySessionExpiryMilliseconds(session.sessionExpiresAt);
      let grant: Verified | undefined;
      if (result.enabled && result.standingReady && !result.recoveryRequired &&
          hasActiveCaptainSession(session) && expiresAt !== null && expiresAt > Date.now()) {
        try {
          const standing = captainStandingFrom(result.standing, session.actorId);
          grant = { kind: "allowed", session, standing, expiresAt };
        } catch {
          // Invalid or absent DSH approval cannot admit an Identity role.
        }
      }
      retire(request);
      clearExpiry();
      if (!grant) {
        publish({ kind: "denied" });
        return;
      }
      publish(grant);
      scheduleExpiry(grant);
    } catch {
      if (!retire(request)) return;
      clearExpiry();
      publish({ kind: "unavailable" });
    }
  }

  async function leave(actorId: string) {
    if (!active || current || pendingActor !== actorId) return;
    clearExpiry();
    publish({ kind: "signing-out" });
    const request = begin(8_000, "sign-out-unconfirmed");
    try {
      await port.leave(request.controller.signal, actorId);
      if (!retire(request)) return;
      pendingActor = undefined;
      publish({ kind: "denied" });
    } catch (error) {
      if (!retire(request)) return;
      if (error && typeof error === "object" && "code" in error && error.code === "CAPTAIN_CONTEXT_CHANGED") {
        pendingActor = undefined;
        publish({ kind: "denied" });
      } else {
        publish({ kind: "sign-out-unconfirmed" });
      }
    }
  }

  function suspend() {
    active = false;
    if (current) retire(current, true);
    clearExpiry();
    clearInterval(periodic);
    periodic = undefined;
    publish(initial);
  }

  function activate() {
    active = true;
    if (pendingActor !== undefined) publish({ kind: "sign-out-unconfirmed" });
    else void check();
    periodic = setInterval(() => void check(), 30_000);
  }

  return {
    getSnapshot: () => snapshot,
    getServerSnapshot: () => initial,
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
          if (scope !== token || active === next) return;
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
    retry(expected: CaptainRouteAccess) {
      if (!active || snapshot !== expected) return;
      if (expected.kind === "unavailable") void check();
      else if (expected.kind === "sign-out-unconfirmed" && pendingActor !== undefined) void leave(pendingActor);
    },
    signOut(expected: CaptainRouteAccess) {
      if (!active || snapshot !== expected || expected.kind !== "allowed" || expected.expiresAt <= Date.now()) return;
      pendingActor = expected.session.actorId;
      if (current) retire(current, true);
      void leave(pendingActor);
    },
  };
}
