import { createHttpDeadline, type HttpDeadline } from "@bthwani/http-json";
import { identitySessionClock, identitySessionExpiryMilliseconds } from "@bthwani/identity";
import { type CommercialAgreementReview, parseCommercialAgreementReview, WltDecisionError } from "@bthwani/wlt";
import { type MerchantSession, type MerchantStoreVisit, type MerchantWorkspaceAccess, merchantSessionRemaining, merchantStoreVisit, sameMerchantStoreVisit } from "../access/entry-access";
import type { DecisionDraft, MerchantDecision } from "./commercial-agreement-recovery";

type DecisionStatus = "sending" | "uncertain" | "rejected" | "invalid";
type View = Readonly<{ state: "hidden" | "loading" | "error" } | { state: "ready"; review: CommercialAgreementReview; decision?: DecisionStatus }>;
const hidden: View = Object.freeze({ state: "hidden" });
const timeoutMs = 8000;
type Read = (actorId: string, storeId: string, signal: AbortSignal, session?: MerchantSession) => Promise<{ value: CommercialAgreementReview; expiresAt: number }>;
type Request = { controller: AbortController; deadline: HttpDeadline; timer: ReturnType<typeof setTimeout>; timeoutView: View };
type Outcome =
  | { kind: "review"; review: CommercialAgreementReview; expiresAt: number; now: () => number }
  | { kind: "failure"; view: View }
  | { kind: "reload" };
type Submit = (actorId: string, storeId: string, draft: DecisionDraft, signal: AbortSignal, admitted: () => boolean, session?: MerchantSession) => Promise<void>;

export function createCommercialAgreementController(actorId: string, storeId: string, read: Read, submit?: Submit) {
  let view: View = hidden;
  let binding: { source: MerchantWorkspaceAccess; familyId?: string } | null = null;
  let active: Request | null = null;
  let visit: MerchantStoreVisit | null = null;
  let reviewExpiry = 0;
  let reviewNow: (() => number) | undefined;
  let reviewTimer: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();

  function publish(next: View) {
    view = Object.freeze(next);
    for (const listener of listeners) listener();
  }
  function scope() {
    const owner = binding;
    if (!owner) return null;
    const current = merchantStoreVisit(owner.source.getSnapshot(), actorId, storeId);
    return current && current.session.familyId === owner.familyId ? current : null;
  }
  function admitted() {
    return sameMerchantStoreVisit(visit, scope());
  }
  // The parent grants current access; an individual financial receipt also
  // has its own non-extendable deadline. Session renewal cannot extend it.
  function reviewCurrent() {
    return view.state !== "ready" || reviewNow !== undefined && reviewNow() < reviewExpiry;
  }
  function getSnapshot() {
    return view === hidden || !admitted() || !reviewCurrent() ? hidden : view;
  }
  function clearReview() {
    clearTimeout(reviewTimer);
    reviewTimer = undefined;
    reviewExpiry = 0;
    reviewNow = undefined;
  }
  function scheduleReview(expiry: number, now: () => number) {
    clearReview();
    reviewExpiry = expiry;
    reviewNow = now;
    const owned = binding;
    function elapsed() {
      if (binding !== owned || reviewExpiry !== expiry || reviewNow !== now) return;
      const remaining = expiry - now();
      if (remaining > 0) {
        reviewTimer = setTimeout(elapsed, Math.min(Math.ceil(remaining), 2_147_483_647));
        return;
      }
      conceal();
      if (binding === owned && admitted() && view === hidden && !active) void load();
    }
    reviewTimer = setTimeout(elapsed, Math.min(Math.max(0, Math.ceil(expiry - now())), 2_147_483_647));
  }
  function retire(request: Request) {
    if (active !== request) return null;
    const owner = binding, originalVisit = visit, previous = view;
    active = null;
    clearTimeout(request.timer);
    return () => binding === owner && visit === originalVisit && active === null && view === previous;
  }
  function conceal() {
    const request = active;
    if (request) retire(request);
    clearReview();
    try {
      if (view !== hidden) publish(hidden);
    } finally {
      request?.controller.abort();
    }
  }
  function unavailable(request: Request, owns: () => boolean, discardReview = false) {
    request.controller.abort();
    // Abort may synchronously replace the binding, visit or request.
    if (!owns()) return;
    if (discardReview) clearReview();
    if (!owns()) return;
    if (!admitted()) {
      conceal();
    } else if (!reviewCurrent()) {
      const owner = binding;
      conceal();
      if (binding === owner && admitted() && view === hidden && !active) void load();
    } else if (owns()) {
      publish(request.timeoutView);
    }
  }
  function expired(request: Request) {
    const owns = retire(request);
    if (owns) unavailable(request, owns);
  }

  // An operation must retain its actual generation, authority and elapsed
  // budget at every admission boundary, not only when its timer fires.
  function admit(request: Request) {
    if (active !== request) return false;
    if (!admitted() || !reviewCurrent()) {
      conceal();
      return false;
    }
    if (request.deadline.remaining() <= 0) {
      expired(request);
      return false;
    }
    return true;
  }

  function begin(timeoutView: View) {
    const controller = new AbortController();
    const deadline = createHttpDeadline(timeoutMs);
    const request: Request = {
      controller, deadline, timeoutView,
      timer: setTimeout(() => expired(request), Math.ceil(deadline.remaining())),
    };
    active = request;
    return request;
  }

  // A response, refusal or command acknowledgement is only a candidate
  // outcome until the original request is retired and its admission rechecked.
  // Timer installation and cleanup cannot extend either financial receipt.
  function settle(request: Request, outcome: Outcome) {
    if (!admit(request)) return;
    const owns = retire(request);
    if (!owns) return;
    const current = () => owns() && !request.controller.signal.aborted &&
      admitted() && reviewCurrent() && request.deadline.remaining() > 0 && owns();
    if (!current()) {
      unavailable(request, owns);
      return;
    }
    if (outcome.kind === "review") {
      const { expiresAt, now, review } = outcome;
      if (!(expiresAt > now())) {
        unavailable(request, owns, true);
        return;
      }
      scheduleReview(expiresAt, now);
      if (!current() || !(expiresAt > now()) || !owns()) {
        unavailable(request, owns, true);
        return;
      }
      publish({ state: "ready", review });
    } else if (outcome.kind === "reload") {
      void load();
    } else {
      publish(outcome.view);
    }
  }

  async function load() {
    if (!admitted() || active) return;
    const session = binding?.source.getSnapshot().session;
    const initialExpiry = session ? identitySessionExpiryMilliseconds(session.sessionExpiresAt) : null;
    if (!session || initialExpiry === null || merchantSessionRemaining(session) <= 0) return;
    const now = identitySessionClock(session);
    clearReview();
    const request = begin({ state: "error" });
    let outcome: Outcome;
    try {
      publish({ state: "loading" });
      if (!admit(request)) return;
      const receipt = await read(actorId, storeId, request.controller.signal, session);
      if (!admit(request)) return;
      const current = binding?.source.getSnapshot().session;
      const currentExpiry = current ? identitySessionExpiryMilliseconds(current.sessionExpiresAt) : null;
      const expiresAt = Math.min(initialExpiry, receipt.expiresAt, currentExpiry ?? 0);
      if (!Number.isSafeInteger(receipt.expiresAt) || !(expiresAt > now())) throw new Error("Agreement receipt expired");
      const review = parseCommercialAgreementReview(receipt.value, storeId);
      if (review.proposal) {
        Object.freeze(review.proposal.fulfillmentModes);
        Object.freeze(review.proposal);
      }
      outcome = { kind: "review", review: Object.freeze(review), expiresAt, now };
    } catch {
      outcome = { kind: "failure", view: { state: "error" } };
    }
    settle(request, outcome);
  }

  async function decide(expected: View, decision: MerchantDecision["decision"], reason: string) {
    if (!submit || active || expected !== getSnapshot() || expected.state !== "ready") return;
    const proposal = expected.review.proposal;
    if (proposal?.reviewState !== "AWAITING_MERCHANT_CONSENT") return;
    const status = (value: DecisionStatus): View => ({ state: "ready", review: expected.review, decision: value });
    const request = begin(status("uncertain"));
    let outcome: Outcome;
    try {
      publish(status("sending"));
      if (!admit(request)) return;
      await submit(actorId, storeId, { decision, reason, version: proposal.version, proposalOperationId: proposal.operationId },
        request.controller.signal, () => admit(request), binding?.source.getSnapshot().session ?? undefined);
      outcome = { kind: "reload" };
    } catch (error) {
      const result = error instanceof WltDecisionError && error.outcome !== "UNCONFIRMED"
        ? error.status === 400 ? "invalid" : "rejected" : "uncertain";
      outcome = { kind: "failure", view: status(result) };
    }
    settle(request, outcome);
  }

  function bindWorkspace(source: MerchantWorkspaceAccess) {
    if (binding) throw Error("Agreement already mounted");
    const familyId = source.getSnapshot().standing?.session.familyId;
    const owned = { source, ...(familyId === undefined ? {} : { familyId }) };
    binding = owned;
    let unsubscribe: (() => void) | undefined;
    function reconcile() {
      if (binding !== owned) return;
      if (!admitted()) {
        visit = null;
        conceal();
        if (binding !== owned) return;
        visit = scope();
      } else if (!reviewCurrent()) conceal();
      if (binding === owned && admitted() && view === hidden && !active) void load();
    }
    function stop() {
      if (binding !== owned) return;
      binding = null;
      visit = null;
      try { unsubscribe?.(); } finally { conceal(); }
    }
    try {
      unsubscribe = source.subscribe(reconcile);
      reconcile();
      return stop;
    } catch (error) {
      stop();
      throw error;
    }
  }
  function refresh(expected: View) {
    if (expected !== getSnapshot() || expected === hidden || active) return;
    void load();
  }
  return {
    getSnapshot,
    getServerSnapshot: () => hidden,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    bindWorkspace, refresh, decide,
  };
}
