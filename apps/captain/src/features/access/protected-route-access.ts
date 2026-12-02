import { type CaptainStanding, captainStandingFrom } from "@bthwani/dsh";
import { identitySessionExpiryMilliseconds } from "@bthwani/identity";
import { createCaptainAccessLifetime } from "./access-lifetime.ts";
import type { leaveCaptainAdmission, readCaptainAdmission } from "./admission-transport";
import { type CaptainSessionView, hasActiveCaptainSession } from "./captain-session.ts";

type Verified = Readonly<{ kind: "allowed"; session: CaptainSessionView; standing: CaptainStanding; expiresAt: number }>;
export type CaptainRouteAccess = Verified | Readonly<{
  kind: "checking" | "denied" | "unavailable" | "signing-out" | "sign-out-unconfirmed";
}>;
type Port = Readonly<{ read: typeof readCaptainAdmission; leave: typeof leaveCaptainAdmission }>;
const initial = Object.freeze({ kind: "checking" } as const);

/** Presentation only: Identity and DSH still own authority. */
export function createCaptainProtectedAccess(port: Port) {
  let snapshot: CaptainRouteAccess = initial;
  const listeners = new Set<() => void>();
  let pendingActor: string | undefined;
  const lifetime = createCaptainAccessLifetime(true, () => publish(initial), visit => {
    if (pendingActor !== undefined) publish({ kind: "sign-out-unconfirmed" });
    else void check(visit);
  }, visit => { void check(visit); });

  function publish(next: CaptainRouteAccess) {
    if (snapshot.kind === next.kind && next.kind !== "allowed") return;
    snapshot = Object.freeze(next);
    for (const notify of listeners) notify();
  }
  function getSnapshot(): CaptainRouteAccess {
    return snapshot.kind === "allowed" && snapshot.expiresAt <= Date.now() ? initial : snapshot;
  }
  function unavailable() {
    lifetime.clearExpiry();
    publish({ kind: "unavailable" });
  }
  function check(visit: object) {
    if (pendingActor !== undefined || snapshot.kind === "denied") return;
    return lifetime.run(visit, {
      timeout: 20_000,
      start() {
        if (getSnapshot().kind !== "allowed") {
          lifetime.clearExpiry();
          publish(initial);
        }
      },
      async task(signal) {
        const result = await port.read(signal);
        signal.throwIfAborted();
        const session = result.session;
        const expiresAt = session && identitySessionExpiryMilliseconds(session.sessionExpiresAt);
        if (result.enabled && result.standingReady && !result.recoveryRequired &&
            hasActiveCaptainSession(session) && expiresAt !== null && expiresAt > Date.now()) {
          try {
            return Object.freeze({ kind: "allowed" as const, session: Object.freeze({ ...session }),
              standing: Object.freeze(captainStandingFrom(result.standing, session.actorId)), expiresAt });
          } catch {
            // Invalid or absent DSH approval cannot admit an Identity role.
          }
        }
        return null;
      },
      success(grant) {
        lifetime.clearExpiry();
        if (!grant || grant.expiresAt <= Date.now()) {
          publish({ kind: "denied" });
          return;
        }
        lifetime.scheduleExpiry(visit, grant.expiresAt, () => {
          if (snapshot !== grant) return;
          publish(initial);
          void check(visit);
        });
        publish(grant);
      },
      failure: unavailable,
      timeoutReached: unavailable,
    });
  }

  function leave(visit: object, actorId: string) {
    if (pendingActor !== actorId) return;
    const unconfirmed = () => publish({ kind: "sign-out-unconfirmed" });
    return lifetime.run(visit, {
      timeout: 8_000,
      start() {
        lifetime.clearExpiry();
        publish({ kind: "signing-out" });
      },
      task: signal => port.leave(signal, actorId),
      success() {
        pendingActor = undefined;
        publish({ kind: "denied" });
      },
      failure(error) {
        if (error && typeof error === "object" && "code" in error && error.code === "CAPTAIN_CONTEXT_CHANGED") {
          pendingActor = undefined;
          publish({ kind: "denied" });
        } else unconfirmed();
      },
      timeoutReached: unconfirmed,
    });
  }
  return {
    getSnapshot,
    getServerSnapshot: () => initial,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
    focus: lifetime.focus,
    retry(expected: CaptainRouteAccess) {
      const visit = lifetime.capture();
      if (!visit || getSnapshot() !== expected) return;
      if (expected.kind === "unavailable") void check(visit);
      else if (expected.kind === "sign-out-unconfirmed" && pendingActor !== undefined) void leave(visit, pendingActor);
    },
    signOut(expected: CaptainRouteAccess) {
      const visit = lifetime.capture();
      if (!visit || getSnapshot() !== expected || expected.kind !== "allowed") return;
      const actor = expected.session.actorId;
      pendingActor = actor;
      lifetime.cancel(visit);
      void leave(visit, actor);
    },
  };
}
