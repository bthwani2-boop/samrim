import { type IdentityOperatorPermission, identitySessionExpiryMilliseconds } from "@bthwani/identity";
import { readLockedOperatorBrowserSession, subscribeOperatorSessionChanged, withOperatorBrowserSession } from "./operator-browser-session";

export type OperatorWorkspacePresentation = "verified" | "checking" | "unavailable" | "invalidated";
type VerifiedWorkspace = Readonly<{
  actorId: string;
  sessionExpiresAt: string;
  grants: readonly IdentityOperatorPermission[];
  originalOperator: boolean;
}>;

/**
 * Presentation lifetime of a server-admitted workspace, not an authentication
 * authority. A hidden tab is not a denied session. Retain only the current
 * owner-confirmed projection; withdraw it at expiry, invalidation, owner
 * failure or actual suspension. An explicit return always re-verifies.
 */
export function observeOperatorWorkspace(
  expected: VerifiedWorkspace,
  present: (state: OperatorWorkspacePresentation) => void,
  signingOut: () => boolean,
  onInvalidated: () => void,
): () => void {
  let disposed = false;
  let terminal = false;
  let suspended = false;
  let pending = false;
  let generation = 0;
  let deadline: number | null = null;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  const running = () => !disposed && !terminal && !signingOut();
  const publish = (state: OperatorWorkspacePresentation) => {
    if (running()) present(state);
  };

  function enforceExpiry(): boolean {
    if (deadline === null) return false;
    if (deadline > Date.now()) return true;
    deadline = null;
    publish("checking");
    return false;
  }

  function scheduleExpiry() {
    if (!running() || suspended || deadline === null) return;
    expiry = setTimeout(() => {
      if (running() && !suspended && enforceExpiry()) scheduleExpiry();
    }, Math.min(Math.max(0, deadline - Date.now()), 2147483647));
  }

  function arm(value: string): boolean {
    clearTimeout(expiry);
    deadline = identitySessionExpiryMilliseconds(value) ?? 0;
    if (!enforceExpiry()) return false;
    scheduleExpiry();
    return true;
  }

  async function check() {
    if (!running() || suspended || pending) return;
    enforceExpiry();
    const started = generation;
    const current = () => running() && !suspended && generation === started;
    pending = true;
    try {
      const decision = await withOperatorBrowserSession(async () => {
        if (!current()) throw new Error("Obsolete workspace verification");
        return readLockedOperatorBrowserSession();
      });
      if (!current()) return;
      if (!decision || decision.actorId !== expected.actorId ||
          decision.originalOperator !== expected.originalOperator ||
          decision.grants.length !== expected.grants.length ||
          !expected.grants.every(grant => decision.grants.includes(grant))) {
        publish("invalidated");
        terminal = true;
        clearTimeout(expiry);
        onInvalidated();
        return;
      }
      if (!arm(decision.sessionExpiresAt)) throw new Error("Expired workspace verification");
      publish("verified");
    } catch {
      if (current()) publish("unavailable");
    } finally {
      pending = false;
      if (running() && !suspended && generation !== started) void check();
    }
  }

  function recheck() {
    if (!running()) return;
    generation++;
    publish("checking");
    void check();
  }
  // Browser visibility and focus are independent scheduling observations.
  // An occluded but focused workspace can still be in active use. Neither
  // signal grants authority; every check requires the canonical owner receipt.
  // A genuinely background, unfocused tab must not keep its session alive.
  const activeWorkspace = () => document.visibilityState === "visible" || document.hasFocus();

  function visibility() {
    if (document.visibilityState === "visible") recheck();
    else enforceExpiry();
  }
  function suspend() {
    if (!running()) return;
    suspended = true;
    generation++;
    clearTimeout(expiry);
    publish("checking");
  }
  function resume() {
    if (!running()) return;
    suspended = false;
    recheck();
  }
  const timer = setInterval(() => {
    if (!running() || suspended) return;
    enforceExpiry();
    if (activeWorkspace()) void check();
  }, 30_000);
  const unsubscribe = subscribeOperatorSessionChanged(recheck);
  window.addEventListener("focus", recheck);
  window.addEventListener("pageshow", resume);
  window.addEventListener("pagehide", suspend);
  document.addEventListener("visibilitychange", visibility);
  document.addEventListener("freeze", suspend);
  document.addEventListener("resume", resume);
  arm(expected.sessionExpiresAt);
  void check();

  return () => {
    disposed = true;
    clearTimeout(expiry);
    clearInterval(timer);
    unsubscribe();
    window.removeEventListener("focus", recheck);
    window.removeEventListener("pageshow", resume);
    window.removeEventListener("pagehide", suspend);
    document.removeEventListener("visibilitychange", visibility);
    document.removeEventListener("freeze", suspend);
    document.removeEventListener("resume", resume);
  };
}
