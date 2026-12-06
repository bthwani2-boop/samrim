import { type BrowserOperatorWorkspaceAccess, createIdentityExpiryClock, IdentityClientError, identitySessionExpiryMilliseconds } from "@bthwani/identity";
import { readOperatorBrowserAccess, subscribeOperatorSessionChanged } from "./operator-browser-session.ts";

export type OperatorWorkspaceState =
  | { status: "checking" | "unavailable"; access: BrowserOperatorWorkspaceAccess | null }
  | { status: "guest" | "invalidated"; access: null }
  | { status: "verified"; access: BrowserOperatorWorkspaceAccess };

export function sameOperatorWorkspaceAccess(a: BrowserOperatorWorkspaceAccess, b: BrowserOperatorWorkspaceAccess): boolean {
  return a.session.actorId === b.session.actorId && a.session.familyId === b.session.familyId &&
    a.originalOperator === b.originalOperator && a.grants.length === b.grants.length &&
    a.grants.every(grant => b.grants.includes(grant));
}

/** Presentation, not authorization. A document never installs a different
 * family on an already admitted workspace. Owner reads are bounded, and
 * activation/expiry/notification withdraw evidence independently. */
export function observeOperatorWorkspace(present: (state: OperatorWorkspaceState) => void): () => void {
  const now = createIdentityExpiryClock();
  let disposed = false, terminal = false, suspended = false;
  let generation = 0, activation = false;
  let verified: BrowserOperatorWorkspaceAccess | null = null;
  let deadline = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: AbortController | null = null;
  const running = () => !disposed && !terminal;
  function withdraw(status: "checking" | "unavailable" | "guest" | "invalidated") {
    if (!running()) return;
    if (status === "checking" || status === "unavailable") present({ status, access: verified });
    else present({ status, access: null });
  }
  function enforce() {
    if (deadline && deadline <= now()) {
      deadline = 0;
      withdraw("checking");
    }
  }
  function schedule() {
    clearTimeout(timer);
    if (!running() || suspended || !deadline) return;
    timer = setTimeout(() => { enforce(); schedule(); }, Math.min(Math.max(0, deadline - now()), 2147483647));
  }
  async function check() {
    if (!running() || suspended || pending) return;
    enforce();
    const started = generation;
    const controller = new AbortController();
    pending = controller;
    const current = () => running() && !suspended && started === generation && !controller.signal.aborted;
    try {
      const next = await readOperatorBrowserAccess(AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]), verified?.session);
      if (!current()) return;
      if (verified && (!next || !sameOperatorWorkspaceAccess(verified, next))) {
        withdraw("invalidated"); terminal = true; clearTimeout(timer); return;
      }
      if (!next) { deadline = 0; clearTimeout(timer); withdraw("guest"); return; }
      const expiry = identitySessionExpiryMilliseconds(next.session.sessionExpiresAt);
      if (expiry === null || expiry <= now()) throw new Error("Expired Operator access");
      if (!verified || verified.session.sessionExpiresAt !== next.session.sessionExpiresAt) verified = next;
      deadline = expiry; schedule();
      present({ status: "verified", access: verified });
    } catch (error) {
      if (current()) {
        if (error instanceof IdentityClientError && error.code === "SESSION_CONTEXT_CHANGED") {
          withdraw("invalidated"); terminal = true; clearTimeout(timer);
        } else { activation = false; withdraw("unavailable"); }
      }
    } finally {
      if (pending === controller) pending = null;
      if (running() && !suspended && generation !== started) void check();
    }
  }
  function invalidate() {
    if (!running()) return;
    generation++; pending?.abort(); withdraw("checking"); void check();
  }
  function activate() {
    if (!running() || suspended || activation) return;
    activation = true; invalidate();
  }
  function depart() { activation = false; enforce(); }
  function visibility() { if (document.visibilityState === "visible") activate(); else depart(); }
  function suspend() {
    if (!running() || suspended) return;
    suspended = true; activation = false; generation++; pending?.abort(); clearTimeout(timer); withdraw("checking");
  }
  function resume() { if (suspended) { suspended = false; activate(); } }
  function pageShown(event: PageTransitionEvent) { if (suspended) resume(); else if (event.persisted) activate(); }
  const interval = setInterval(() => {
    if (!running() || suspended) return;
    enforce();
    if (document.visibilityState === "visible" || document.hasFocus()) void check();
  }, 30000);
  const unsubscribe = subscribeOperatorSessionChanged(() => { activation = false; invalidate(); });
  window.addEventListener("focus", activate);
  window.addEventListener("blur", depart);
  window.addEventListener("pageshow", pageShown);
  window.addEventListener("pagehide", suspend);
  document.addEventListener("visibilitychange", visibility);
  document.addEventListener("freeze", suspend);
  document.addEventListener("resume", resume);
  withdraw("checking"); void check();
  return () => {
    disposed = true; pending?.abort(); clearTimeout(timer); clearInterval(interval); unsubscribe();
    window.removeEventListener("focus", activate);
    window.removeEventListener("blur", depart);
    window.removeEventListener("pageshow", pageShown);
    window.removeEventListener("pagehide", suspend);
    document.removeEventListener("visibilitychange", visibility);
    document.removeEventListener("freeze", suspend);
    document.removeEventListener("resume", resume);
  };
}
