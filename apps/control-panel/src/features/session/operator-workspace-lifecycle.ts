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
 * authority. Visibility and focus describe one browser activation, not separate
 * session verdicts. Owner changes and actual suspension invalidate pending
 * receipts independently. Only the owner can admit or renew a session.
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
  let activationGeneration: number | null = null;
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
      if (current()) {
        activationGeneration = null;
        publish("unavailable");
      }
    } finally {
      pending = false;
      if (running() && !suspended && generation !== started) void check();
    }
  }

  // A focus and visibility event can describe the same return, in either order.
  // A subsequent departure ends that activation. Keep the generation marker
  // through receipt settlement, so delayed duplicate events cannot withdraw a
  // freshly verified projection. A failed receipt permits an explicit retry.
  function activate() {
    if (!running() || suspended || activationGeneration === generation) return;
    activationGeneration = ++generation;
    publish("checking");
    void check();
  }

  function depart() {
    if (!running()) return;
    activationGeneration = null;
    enforceExpiry();
  }

  function ownerChanged() {
    if (!running()) return;
    activationGeneration = null;
    generation++;
    publish("checking");
    void check();
  }

  function visibility() {
    if (document.visibilityState === "visible") activate();
    else depart();
  }

  function suspend() {
    if (!running() || suspended) return;
    suspended = true;
    activationGeneration = null;
    generation++;
    clearTimeout(expiry);
    publish("checking");
  }

  function resume() {
    if (!running() || !suspended) return;
    suspended = false;
    activate();
  }

  function pageShown(event: PageTransitionEvent) {
    // The initial pageshow follows a new document's load. The entry check
    // already covers it. Only an actual suspended/cached document returns.
    if (suspended) resume();
    else if (event.persisted) activate();
  }

  const timer = setInterval(() => {
    if (!running() || suspended) return;
    enforceExpiry();
    // Genuine background tabs do not renew periodically. Occlusion alone
    // cannot suppress checks for a focused workspace.
    if (document.visibilityState === "visible" || document.hasFocus()) void check();
  }, 30_000);
  const unsubscribe = subscribeOperatorSessionChanged(ownerChanged);
  window.addEventListener("focus", activate);
  window.addEventListener("blur", depart);
  window.addEventListener("pageshow", pageShown);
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
    window.removeEventListener("focus", activate);
    window.removeEventListener("blur", depart);
    window.removeEventListener("pageshow", pageShown);
    window.removeEventListener("pagehide", suspend);
    document.removeEventListener("visibilitychange", visibility);
    document.removeEventListener("freeze", suspend);
    document.removeEventListener("resume", resume);
  };
}
