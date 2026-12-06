import { createHttpDeadline, type HttpDeadline } from "@bthwani/http-json";
import { type CustomerWalletBalance, type FundingHistory, mergeFundingHistory, reconcileFundingHistory } from "@bthwani/wlt";
import { createPrivatePresentationScope, type PrivatePresentationScope } from "../access/private-presentation-scope.ts";

type Denied = { kind: "signed-out" | "unavailable" };
type Balance = { kind: "ready"; balance: CustomerWalletBalance; expiresAt: number; familyId?: string } | Denied;
type History = { kind: "ready"; history: FundingHistory; expiresAt: number; familyId?: string } | Denied;
export type WalletView = Readonly<{
  balance: Balance | null;
  history: History | null;
  loadingMore: boolean;
  moreError: boolean;
}>;

type Readers = {
  active: () => boolean;
  readBalance: (signal: AbortSignal, actor?: string, familyId?: string) => Promise<Balance>;
  readHistory: (signal: AbortSignal, cursor?: string, actor?: string, familyId?: string) => Promise<History>;
};
type Timer = ReturnType<typeof setTimeout>;
type Work = { controller: AbortController; deadline: HttpDeadline; timer?: Timer };

export const emptyWalletView: WalletView = Object.freeze({
  balance: null, history: null, loadingMore: false, moreError: false,
});
const signedOutView: WalletView = Object.freeze({ ...emptyWalletView, balance: { kind: "signed-out" as const } });
const readBudget = 12_000;
const pollInterval = 30_000;

// A foreground scope binds the verified actor independently of its disposable view.
// Only withdrawal of the foreground scope releases that binding.
export function createWalletLifecycle(readers: Readers, publish: (view: WalletView) => void) {
  let foreground: Readonly<{ actorId: string; familyId?: string }> | undefined;
  let view = emptyWalletView;
  let stopped = false;
  let current: Work | undefined;
  let evidence: PrivatePresentationScope | undefined;
  // The foreground account binding survives disposable evidence generations.
  // A fresh full snapshot may replace, but never extend, its predecessor.
  const lifetime = createPrivatePresentationScope(readers.active, scope => {
    evidence = scope;
    return () => { if (evidence === scope) evidence = undefined; };
  }, { onExpired: () => { if (!stopped) withdraw("signed-out"); } });

  function update(next: WalletView) {
    view = Object.freeze(next);
    publish(view);
  }
  function clearExpiry() {
    lifetime.hide();
  }
  function retire(work: Work) {
    if (current !== work) return false;
    current = undefined;
    clearTimeout(work.timer);
    return true;
  }
  function withdraw(kind?: Denied["kind"]) {
    const previous = current;
    if (previous) retire(previous);
    clearExpiry();
    // Remove private evidence before callbacks can re-enter; keep the actor bound.
    try { update(kind ? { ...emptyWalletView, balance: { kind } } : emptyWalletView); }
    finally { previous?.controller.abort(); }
  }
  function suspend() {
    foreground = undefined;
    withdraw();
  }
  function replaceEvidence(at: number) {
    if (!lifetime.isTimeValid(at)) return false;
    lifetime.hide();
    lifetime.sync();
    return evidence?.admitExpiry(at) === true;
  }
  function validEvidence() {
    return evidence?.isCurrent() === true;
  }

  function visible(expected: WalletView) {
    if (stopped || !readers.active() || expected !== view) return emptyWalletView;
    return view.balance?.kind === "ready" && !validEvidence() ? signedOutView : view;
  }

  function reserve(timeout: (work: Work) => void) {
    const previous = current;
    if (previous) retire(previous);
    const work: Work = { controller: new AbortController(), deadline: createHttpDeadline(readBudget) };
    current = work;
    work.timer = setTimeout(() => timeout(work), Math.ceil(work.deadline.remaining()));
    return { work, previous };
  }
  function isCurrent(work: Work) {
    return !stopped && work === current && !work.controller.signal.aborted && readers.active();
  }
  function admit(work: Work, timeout: (work: Work) => void) {
    if (!isCurrent(work)) return false;
    if (work.deadline.remaining() > 0 && lifetime.isTimeValid()) return true;
    timeout(work);
    return false;
  }

  function refresh(silent: boolean) {
    if (stopped) return;
    if (!readers.active()) { suspend(); return; }
    if (silent && current) return;
    const context = foreground;
    const actor = context?.actorId;
    const prior = view.history?.kind === "ready" && validEvidence() ? view.history : undefined;
    const retainPrevious = silent && view.balance?.kind === "ready";
    if (retainPrevious && !validEvidence()) {
      withdraw("signed-out");
      return;
    }
    function timeout(work: Work) {
      if (isCurrent(work)) withdraw("unavailable");
    }
    const { work, previous } = reserve(timeout);
    try {
      if (!silent) {
        clearExpiry();
        update(emptyWalletView);
      }
    } finally {
      previous?.controller.abort();
    }
    void (async () => {
      try {
        if (!admit(work, timeout)) return;
        const balance = await readers.readBalance(work.controller.signal, actor, context?.familyId);
        if (!admit(work, timeout)) return;
        if (balance.kind !== "ready") { withdraw(balance.kind); return; }
        const verifiedActor = balance.balance.actorId;
        if (!verifiedActor || (context !== undefined && (actor !== verifiedActor || context.familyId !== balance.familyId)) ||
            !lifetime.isTimeValid(balance.expiresAt) ||
            (retainPrevious && !validEvidence())) {
          withdraw("signed-out");
          return;
        }
        foreground = Object.freeze({ actorId: verifiedActor, ...(balance.familyId === undefined ? {} : { familyId: balance.familyId }) });
        if (!retainPrevious) {
          if (!replaceEvidence(balance.expiresAt)) { withdraw("signed-out"); return; }
          update({ ...emptyWalletView, balance });
        }
        if (!admit(work, timeout)) return;
        const history = await readers.readHistory(work.controller.signal, undefined, verifiedActor, balance.familyId);
        if (!admit(work, timeout)) return;
        if (history.kind !== "ready") { withdraw(history.kind); return; }
        const until = Math.min(balance.expiresAt, history.expiresAt);
        if (history.history.actorId !== verifiedActor || history.familyId !== balance.familyId || !lifetime.isTimeValid(until) ||
            !validEvidence()) {
          withdraw("signed-out");
          return;
        }
        const reconciled = prior
          ? reconcileFundingHistory(prior.history, history.history, silent && validEvidence())
          : { history: history.history, retained: false };
        const confirmed: History = {
          kind: "ready", history: reconciled.history,
          ...(history.familyId === undefined ? {} : { familyId: history.familyId }),
          expiresAt: reconciled.retained && prior ? Math.min(prior.expiresAt, history.expiresAt) : history.expiresAt,
        };
        if (!admit(work, timeout)) return;
        retire(work);
        if (!replaceEvidence(Math.min(balance.expiresAt, confirmed.expiresAt))) { withdraw("signed-out"); return; }
        update({ balance, history: confirmed, loadingMore: false, moreError: reconciled.retained && view.moreError });
      } catch {
        timeout(work);
      }
    })();
  }

  function loadMore(expected: WalletView) {
    if (stopped || !readers.active() || current || expected !== view ||
        view.balance?.kind !== "ready" || view.history?.kind !== "ready") return;
    const { balance, history } = view;
    const cursor = history.history.nextCursor;
    if (!cursor) return;
    const context = foreground;
    const actor = context?.actorId;
    if (actor === undefined || balance.balance.actorId !== actor ||
        history.history.actorId !== actor || balance.familyId !== context?.familyId || history.familyId !== context?.familyId || !validEvidence()) {
      withdraw("signed-out");
      return;
    }
    function failed(work: Work) {
      if (!isCurrent(work)) return;
      if (!validEvidence()) { withdraw("signed-out"); return; }
      retire(work);
      try { update({ ...view, loadingMore: false, moreError: true }); }
      finally { work.controller.abort(); }
    }
    const { work } = reserve(failed);
    update({ ...view, loadingMore: true, moreError: false });
    void (async () => {
      try {
        if (!admit(work, failed)) return;
        const next = await readers.readHistory(work.controller.signal, cursor, actor, context?.familyId);
        if (!admit(work, failed)) return;
        if (next.kind === "signed-out") { withdraw("signed-out"); return; }
        if (next.kind !== "ready") { failed(work); return; }
        const until = Math.min(balance.expiresAt, history.expiresAt, next.expiresAt);
        if (next.history.actorId !== actor || next.familyId !== context?.familyId || !lifetime.isTimeValid(until)) {
          withdraw("signed-out");
          return;
        }
        const combined = mergeFundingHistory(history.history, next.history);
        if (!admit(work, failed)) return;
        retire(work);
        if (evidence?.admitExpiry(until) !== true) { withdraw("signed-out"); return; }
        update({
          balance,
          history: { kind: "ready", history: combined, ...(history.familyId === undefined ? {} : { familyId: history.familyId }), expiresAt: Math.min(history.expiresAt, next.expiresAt) },
          loadingMore: false,
          moreError: false,
        });
      } catch {
        failed(work);
      }
    })();
  }

  const interval = setInterval(() => refresh(true), pollInterval);
  return {
    visible,
    sync: () => refresh(false),
    refresh(expected: WalletView) {
      if (expected !== view || stopped || !readers.active()) return;
      if (view.balance?.kind === "ready" && !validEvidence()) { withdraw("signed-out"); return; }
      refresh(false);
    },
    loadMore,
    hide: suspend,
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(interval);
      suspend();
      lifetime.dispose();
    },
  };
}
