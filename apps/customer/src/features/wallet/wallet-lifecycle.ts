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
type Work = {
  kind: "refresh" | "page";
  controller: AbortController;
  deadline: HttpDeadline;
  timer: Timer | undefined;
};
type Projection = {
  view: WalletView;
  expiresAt: number;
  evidence: "replace" | "narrow";
  complete: boolean;
};

export const emptyWalletView: WalletView = Object.freeze({
  balance: null, history: null, loadingMore: false, moreError: false,
});
const signedOutView: WalletView = Object.freeze({ ...emptyWalletView, balance: { kind: "signed-out" as const } });
const readBudget = 12_000;
const pollInterval = 30_000;

// The foreground actor binding outlives disposable projections. WLT owns all
// financial facts and history reconciliation; the presentation owns admission.
export function createWalletLifecycle(readers: Readers, publish: (view: WalletView) => void) {
  let foreground: Readonly<{ actorId: string; familyId?: string }> | undefined;
  let view = emptyWalletView;
  let stopped = false;
  let current: Work | undefined;
  let evidence: PrivatePresentationScope | undefined;
  const lifetime = createPrivatePresentationScope(readers.active, scope => {
    evidence = scope;
    return () => { if (evidence === scope) evidence = undefined; };
  }, { onExpired: () => { if (!stopped) withdraw("signed-out"); } });

  function update(next: WalletView) {
    view = Object.freeze(next);
    publish(view);
  }

  function clearRequestTimer(work: Work) {
    const timer = work.timer;
    work.timer = undefined;
    if (timer !== undefined) clearTimeout(timer);
  }

  function withdraw(kind?: Denied["kind"]) {
    const previous = current;
    current = undefined;
    if (previous) clearRequestTimer(previous);
    lifetime.hide();
    try { update(kind ? { ...emptyWalletView, balance: { kind } } : emptyWalletView); }
    finally { previous?.controller.abort(); }
  }

  function suspend() {
    foreground = undefined;
    withdraw();
  }

  function validEvidence() {
    return evidence?.isCurrent() === true;
  }

  function validExpiry(at: number) {
    return Number.isSafeInteger(at) && lifetime.isTimeValid(at);
  }

  function visible(expected: WalletView) {
    if (stopped || !readers.active() || expected !== view) return emptyWalletView;
    return view.balance?.kind === "ready" && !validEvidence() ? signedOutView : view;
  }

  function isCurrent(work: Work) {
    return !stopped && work === current && !work.controller.signal.aborted && readers.active();
  }

  function failed(work: Work) {
    if (!isCurrent(work)) return;
    if (work.kind === "refresh") {
      withdraw("unavailable");
      return;
    }
    // A failed continuation may retain only the already admitted projection.
    // Timer retirement is itself part of the settlement boundary.
    clearRequestTimer(work);
    if (!isCurrent(work)) return;
    if (!validEvidence()) { withdraw("signed-out"); return; }
    if (!isCurrent(work)) return;
    current = undefined;
    try { update({ ...view, loadingMore: false, moreError: true }); }
    finally { work.controller.abort(); }
  }

  function admit(work: Work) {
    if (!isCurrent(work)) return false;
    if (lifetime.isTimeValid() && work.deadline.remaining() > 0 && isCurrent(work)) return true;
    failed(work);
    return false;
  }

  function reserve(kind: Work["kind"]) {
    const previous = current;
    const work: Work = { kind, controller: new AbortController(), deadline: createHttpDeadline(readBudget), timer: undefined };
    current = work;
    if (previous) clearRequestTimer(previous);
    work.timer = setTimeout(() => failed(work), Math.ceil(work.deadline.remaining()));
    return { work, previous };
  }

  // Every partial or complete projection is a candidate until evidence is
  // installed and the original request still owns the publication boundary.
  // Keep the reservation through timer retirement, scope replacement/narrowing
  // and the final elapsed-time admission. Never extend a retained page.
  function deliver(work: Work, projection: Projection) {
    if (!admit(work)) return false;
    if (projection.complete) {
      clearRequestTimer(work);
      if (!admit(work)) return false;
    }
    if (!validExpiry(projection.expiresAt)) {
      if (isCurrent(work)) withdraw("signed-out");
      return false;
    }
    if (projection.evidence === "replace") {
      lifetime.hide();
      lifetime.sync();
    }
    if (!isCurrent(work)) return false;
    const accepted = evidence?.admitExpiry(projection.expiresAt) === true;
    if (!isCurrent(work)) return false;
    if (!accepted || !validEvidence()) {
      withdraw("signed-out");
      return false;
    }
    if (!admit(work)) return false;
    if (projection.complete) current = undefined;
    update(projection.view);
    return true;
  }

  function refresh(silent: boolean) {
    if (stopped) return;
    if (!readers.active()) { suspend(); return; }
    if (silent && current) return;
    const context = foreground;
    const actor = context?.actorId;
    const prior = view.history?.kind === "ready" && validEvidence() ? view.history : undefined;
    const retainPrevious = silent && view.balance?.kind === "ready";
    if (retainPrevious && !validEvidence()) { withdraw("signed-out"); return; }

    const { work, previous } = reserve("refresh");
    try {
      if (!silent) {
        lifetime.hide();
        update(emptyWalletView);
      }
    } finally {
      previous?.controller.abort();
    }
    void (async () => {
      try {
        if (!admit(work)) return;
        const balance = await readers.readBalance(work.controller.signal, actor, context?.familyId);
        if (!admit(work)) return;
        if (balance.kind !== "ready") { withdraw(balance.kind); return; }
        const verifiedActor = balance.balance.actorId;
        if (!verifiedActor || (context !== undefined && (actor !== verifiedActor || context.familyId !== balance.familyId)) ||
            !validExpiry(balance.expiresAt) || (retainPrevious && !validEvidence())) {
          withdraw("signed-out");
          return;
        }
        foreground = Object.freeze({ actorId: verifiedActor, ...(balance.familyId === undefined ? {} : { familyId: balance.familyId }) });
        if (!retainPrevious && !deliver(work, {
          view: { ...emptyWalletView, balance }, expiresAt: balance.expiresAt, evidence: "replace", complete: false,
        })) return;
        if (!admit(work)) return;
        const history = await readers.readHistory(work.controller.signal, undefined, verifiedActor, balance.familyId);
        if (!admit(work)) return;
        if (history.kind !== "ready") { withdraw(history.kind); return; }
        if (history.history.actorId !== verifiedActor || history.familyId !== balance.familyId ||
            !validExpiry(balance.expiresAt) || !validExpiry(history.expiresAt) || !validEvidence()) {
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
        deliver(work, {
          view: { balance, history: confirmed, loadingMore: false, moreError: reconciled.retained && view.moreError },
          expiresAt: Math.min(balance.expiresAt, confirmed.expiresAt), evidence: "replace", complete: true,
        });
      } catch {
        failed(work);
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
    const { work } = reserve("page");
    update({ ...view, loadingMore: true, moreError: false });
    void (async () => {
      try {
        if (!admit(work)) return;
        const next = await readers.readHistory(work.controller.signal, cursor, actor, context?.familyId);
        if (!admit(work)) return;
        if (next.kind === "signed-out") { withdraw("signed-out"); return; }
        if (next.kind !== "ready") { failed(work); return; }
        if (next.history.actorId !== actor || next.familyId !== context?.familyId ||
            !validExpiry(balance.expiresAt) || !validExpiry(history.expiresAt) || !validExpiry(next.expiresAt)) {
          withdraw("signed-out");
          return;
        }
        const combined = mergeFundingHistory(history.history, next.history);
        deliver(work, {
          view: {
            balance,
            history: { kind: "ready", history: combined, ...(history.familyId === undefined ? {} : { familyId: history.familyId }), expiresAt: Math.min(history.expiresAt, next.expiresAt) },
            loadingMore: false,
            moreError: false,
          },
          expiresAt: Math.min(balance.expiresAt, history.expiresAt, next.expiresAt), evidence: "narrow", complete: true,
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
