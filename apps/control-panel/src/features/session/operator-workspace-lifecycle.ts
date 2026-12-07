import { type BrowserOperatorWorkspaceAccess, createIdentityExpiryClock, identitySessionExpiryMilliseconds, isIdentitySessionContextLost } from "@bthwani/identity";
import { operatorIdentity, readOperatorBrowserAccess, subscribeOperatorSessionChanged } from "./operator-browser-session.ts";

type VerifiedWorkspace = Readonly<{
  status: "verified";
  access: BrowserOperatorWorkspaceAccess;
  current: () => boolean;
  readProjection: <T>(signal: AbortSignal, load: () => Promise<T>) => Promise<T>;
}>;

export type OperatorWorkspaceState =
  | { status: "checking" | "unavailable"; access: BrowserOperatorWorkspaceAccess | null }
  | { status: "guest" | "invalidated"; access: null }
  | VerifiedWorkspace;

export function sameOperatorWorkspaceAccess(a: BrowserOperatorWorkspaceAccess, b: BrowserOperatorWorkspaceAccess): boolean {
  return a.session.actorId === b.session.actorId && a.session.familyId === b.session.familyId &&
    a.originalOperator === b.originalOperator && a.grants.length === b.grants.length &&
    a.grants.every(grant => b.grants.includes(grant));
}

/** One document-local presentation lifecycle, not an authorization engine.
 * Never replace an admitted family or grant set. Definitive loss is terminal;
 * an unavailable owner conceals the previous projection until fresh proof. */
export function observeOperatorWorkspace(present: (state: OperatorWorkspaceState) => void): () => void {
  const now = createIdentityExpiryClock();
  let phase: "active" | "suspended" | "terminal" | "disposed" = "active";
  let generation = 0;
  let activation = false;
  let verified: BrowserOperatorWorkspaceAccess | null = null;
  let proof: VerifiedWorkspace | null = null;
  let deadline = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: AbortController | null = null;
  const running = () => phase === "active";
  const foreground = () => document.visibilityState === "visible" || document.hasFocus();

  function withdraw(status: "checking" | "unavailable") {
    proof = null;
    if (phase === "active" || phase === "suspended") present({ status, access: verified });
  }
  function retire() {
    if (!running()) return;
    phase = "terminal";
    proof = null;
    generation++;
    deadline = 0;
    verified = null;
    clearTimeout(timer);
    clearInterval(interval);
    pending?.abort();
    present({ status: "invalidated", access: null });
  }
  function expire(): boolean {
    if (!deadline || deadline > now()) return false;
    deadline = 0;
    withdraw("checking");
    return true;
  }
  function schedule() {
    clearTimeout(timer);
    if (!running() || !deadline) return;
    timer = setTimeout(() => {
      if (!running()) return;
      // Conceal immediately at the deadline. A foreground document may renew
      // through the same bounded observer; a background document waits for
      // activation. Never create a second read while one is in flight.
      if (expire() && foreground()) void check();
      schedule();
    }, Math.min(Math.max(0, deadline - now()), 2147483647));
  }
  async function check() {
    if (!running() || pending) return;
    expire();
    const started = generation;
    const controller = new AbortController();
    pending = controller;
    const current = () => running() && started === generation && !controller.signal.aborted;
    try {
      const next = await readOperatorBrowserAccess(AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]), verified?.session);
      if (!current()) return;
      if (verified && (!next || !sameOperatorWorkspaceAccess(verified, next))) {
        retire(); return;
      }
      if (!next) {
        proof = null;
        deadline = 0;
        clearTimeout(timer);
        present({ status: "guest", access: null });
        return;
      }
      const expiry = identitySessionExpiryMilliseconds(next.session.sessionExpiresAt);
      if (expiry === null || expiry <= now()) throw new Error("Expired Operator access");
      if (!verified || verified.session.sessionExpiresAt !== next.session.sessionExpiresAt) {
        verified = next;
        proof = null;
      }
      // A periodic observation with the same admitted generation cannot
      // extend a bound already shortened by a final route observation.
      deadline = proof ? Math.min(deadline, expiry) : expiry;
      schedule();
      if (!proof) {
        const access = verified;
        // The route receives this exact document verification generation and
        // its original monotonic clock. Renewal can issue a new proof, never
        // extend an already dispatched projection or revive a retired visit.
        const current = () => running() && proof === receipt && deadline > now();
        function checkProjection(signal: AbortSignal) {
          signal.throwIfAborted();
          if (!current()) throw new Error("Workspace changed");
        }
        const receipt: VerifiedWorkspace = Object.freeze({
          status: "verified", access, current,
          async readProjection<T>(signal: AbortSignal, load: () => Promise<T>): Promise<T> {
            checkProjection(signal);
            const value = await load();
            checkProjection(signal);
            let observed: BrowserOperatorWorkspaceAccess;
            try {
              observed = await operatorIdentity.readOperatorAccess(signal, access.session);
            } catch (error) {
              // A retired request must not invalidate its successor. An
              // authoritative denial of the current family, however, applies
              // to the whole document, not just the initiating route.
              if (current() && !signal.aborted) {
                if (isIdentitySessionContextLost(error)) retire();
                else withdraw("unavailable");
              }
              throw error;
            }
            checkProjection(signal);
            if (!sameOperatorWorkspaceAccess(access, observed)) {
              retire();
              throw new Error("Workspace changed");
            }
            const observedExpiry = identitySessionExpiryMilliseconds(observed.session.sessionExpiresAt);
            if (observedExpiry === null || observedExpiry <= now()) {
              withdraw("checking");
              throw new Error("Workspace changed");
            }
            // Every route shares this document verification generation.
            // Tighten its original deadline; schedule concealment with the
            // existing timer. A later observation cannot renew this proof.
            deadline = Math.min(deadline, observedExpiry);
            schedule();
            checkProjection(signal);
            return value;
          },
        });
        proof = receipt;
      }
      present(proof);
    } catch (error) {
      if (current()) {
        if (isIdentitySessionContextLost(error)) retire();
        else { activation = false; withdraw("unavailable"); }
      }
    } finally {
      if (pending === controller) pending = null;
      if (running() && generation !== started) void check();
    }
  }
  function invalidate() {
    if (!running()) return;
    generation++;
    pending?.abort();
    withdraw("checking");
    void check();
  }
  function activate() {
    if (!running() || activation) return;
    activation = true;
    invalidate();
  }
  function depart() { activation = false; expire(); }
  function visibility() { if (document.visibilityState === "visible") activate(); else depart(); }
  function suspend() {
    if (!running()) return;
    phase = "suspended";
    activation = false;
    generation++;
    pending?.abort();
    clearTimeout(timer);
    withdraw("checking");
  }
  function resume() {
    if (phase === "suspended") {
      phase = "active";
      activate();
    }
  }
  function pageShown(event: PageTransitionEvent) {
    if (phase === "suspended") resume();
    else if (event.persisted) activate();
  }
  const interval = setInterval(() => {
    if (!running()) return;
    expire();
    if (foreground()) void check();
  }, 30000);
  const unsubscribe = subscribeOperatorSessionChanged(() => { activation = false; invalidate(); });
  window.addEventListener("focus", activate);
  window.addEventListener("blur", depart);
  window.addEventListener("pageshow", pageShown);
  window.addEventListener("pagehide", suspend);
  document.addEventListener("visibilitychange", visibility);
  document.addEventListener("freeze", suspend);
  document.addEventListener("resume", resume);
  withdraw("checking");
  void check();
  return () => {
    phase = "disposed";
    proof = null;
    pending?.abort();
    clearTimeout(timer);
    clearInterval(interval);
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
