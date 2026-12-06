import { type CaptainStanding, captainStandingFrom } from "@bthwani/dsh";
import { IdentityClientError, identitySessionExpiryMilliseconds, isIdentitySessionContextChanged } from "@bthwani/identity";
import { createCaptainAccessLifetime } from "./access-lifetime.ts";
import type { CaptainAdmissionPort } from "./admission-contract.ts";
import { type CaptainSessionView, captainSessionClock, hasActiveCaptainSession } from "./captain-session.ts";

type Verified = Readonly<{ kind: "allowed"; session: CaptainSessionView; familyId?: string; standing: CaptainStanding; expiresAt: number }>;
export type CaptainRouteAccess = Verified | Readonly<{
  kind: "checking" | "denied" | "unavailable" | "signing-out" | "sign-out-unconfirmed";
}>;
type Port = Pick<CaptainAdmissionPort, "read" | "leave">;
const initial = Object.freeze({ kind: "checking" } as const);
function contextChanged(error: unknown) {
  return isIdentitySessionContextChanged(error) ||
    (error instanceof IdentityClientError && error.status === 409 && error.code === "CAPTAIN_CONTEXT_CHANGED");
}

/** Presentation only: Identity and DSH still own authority. */
export function createCaptainProtectedAccess(port: Port) {
  let snapshot: CaptainRouteAccess = initial;
  const listeners = new Set<() => void>();
  let pending: Readonly<{ actorId: string; familyId?: string }> | undefined;
  let bound: Readonly<{ actorId: string; familyId: string | undefined }> | undefined;
  const lifetime = createCaptainAccessLifetime(() => {
    bound = undefined;
    publish(initial);
  }, visit => {
    if (pending !== undefined) publish({ kind: "sign-out-unconfirmed" });
    else void check(visit);
  }, visit => { void check(visit); });

  function publish(next: CaptainRouteAccess) {
    if (snapshot.kind === next.kind && next.kind !== "allowed") return;
    snapshot = Object.freeze(next);
    for (const notify of listeners) notify();
  }
  function getSnapshot(): CaptainRouteAccess {
    return snapshot.kind === "allowed" && !lifetime.isLive(snapshot.expiresAt) ? initial : snapshot;
  }
  function unavailable() {
    lifetime.clearExpiry();
    publish({ kind: "unavailable" });
  }
  function denied() {
    lifetime.clearExpiry();
    publish({ kind: "denied" });
  }
  function check(visit: object) {
    if (pending !== undefined || snapshot.kind === "denied") return;
    const expected = bound;
    return lifetime.run(visit, {
      timeout: 20_000,
      start() {
        if (getSnapshot().kind !== "allowed") {
          lifetime.clearExpiry();
          publish(initial);
        }
      },
      async task(signal) {
        const family = expected?.familyId === undefined ? undefined : { actorId: expected.actorId, familyId: expected.familyId };
        const result = family ? await port.read(signal, family) : await port.read(signal);
        signal.throwIfAborted();
        const session = result.session;
        if (expected && (session?.actorId !== expected.actorId || result.familyId !== expected.familyId)) return null;
        const expiresAt = session && identitySessionExpiryMilliseconds(session.sessionExpiresAt);
        if (result.enabled && result.standingReady && !result.recoveryRequired &&
            hasActiveCaptainSession(session) && expiresAt !== null && lifetime.isLive(expiresAt)) {
          try {
            const previous = getSnapshot();
            // Retain identical admitted evidence across ordinary owner polling,
            // without rebinding consumers or restarting an in-flight interaction.
            const receipt = previous.kind === "allowed" &&
              previous.session.actorId === session.actorId &&
              previous.familyId === result.familyId &&
              previous.session.sessionExpiresAt === session.sessionExpiresAt
              ? previous.session : Object.freeze({ ...session });
            captainSessionClock(receipt, lifetime.now);
            return Object.freeze({ kind: "allowed" as const, session: receipt,
              ...(result.familyId === undefined ? {} : { familyId: result.familyId }),
              standing: Object.freeze(captainStandingFrom(result.standing, session.actorId)), expiresAt });
          } catch {
            // Invalid or absent DSH approval cannot admit an Identity role.
          }
        }
        return null;
      },
      success(grant) {
        lifetime.clearExpiry();
        if (!grant || !lifetime.isLive(grant.expiresAt)) {
          denied();
          return;
        }
        bound = Object.freeze({ actorId: grant.session.actorId, familyId: grant.familyId });
        lifetime.scheduleExpiry(visit, grant.expiresAt, () => {
          if (snapshot !== grant) return;
          publish(initial);
          void check(visit);
        });
        publish(grant);
      },
      failure(error) { if (contextChanged(error)) denied(); else unavailable(); },
      timeoutReached: unavailable,
    });
  }

  function leave(visit: object, target: Readonly<{ actorId: string; familyId?: string }>) {
    if (pending !== target) return;
    const unconfirmed = () => publish({ kind: "sign-out-unconfirmed" });
    return lifetime.run(visit, {
      timeout: 8_000,
      start() {
        lifetime.clearExpiry();
        publish({ kind: "signing-out" });
      },
      task: signal => target.familyId === undefined ? port.leave(signal, target.actorId) : port.leave(signal, target.actorId, target.familyId),
      success() {
        pending = undefined;
        denied();
      },
      failure(error) {
        if (contextChanged(error)) {
          pending = undefined;
          denied();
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
      else if (expected.kind === "sign-out-unconfirmed" && pending !== undefined) void leave(visit, pending);
    },
    signOut(expected: CaptainRouteAccess) {
      const visit = lifetime.capture();
      if (!visit || getSnapshot() !== expected || expected.kind !== "allowed") return;
      const target = Object.freeze({ actorId: expected.session.actorId,
        ...(expected.familyId === undefined ? {} : { familyId: expected.familyId }) });
      pending = target;
      lifetime.cancel(visit);
      void leave(visit, target);
    },
  };
}
