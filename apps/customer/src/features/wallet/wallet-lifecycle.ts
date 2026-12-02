import { type CustomerFundingHistory, type CustomerWalletBalance, mergeCustomerFundingHistory } from "@bthwani/wlt";

type Denied = { kind: "signed-out" | "unavailable" };
type Balance = { kind: "ready"; balance: CustomerWalletBalance; expiresAt: number } | Denied;
type History = { kind: "ready"; history: CustomerFundingHistory; expiresAt: number } | Denied;
export type WalletView = Readonly<{
  balance: Balance | null;
  history: History | null;
  loadingMore: boolean;
  moreError: boolean;
}>;

type Readers = {
  active: () => boolean;
  readBalance: (signal: AbortSignal, actor?: string) => Promise<Balance>;
  readHistory: (signal: AbortSignal, cursor?: string, actor?: string) => Promise<History>;
};
type Timer = ReturnType<typeof setTimeout>;
type Work = { controller: AbortController; deadline: number; timer?: Timer };

export const emptyWalletView: WalletView = Object.freeze({
  balance: null, history: null, loadingMore: false, moreError: false,
});
const signedOutView: WalletView = Object.freeze({ ...emptyWalletView, balance: { kind: "signed-out" as const } });
const readBudget = 12_000;
const pollInterval = 30_000;

function sameFirstPage(a: CustomerFundingHistory, b: CustomerFundingHistory) {
  return a.actorId === b.actorId && a.currency === b.currency &&
    a.hasMore === b.hasMore && a.nextCursor === b.nextCursor &&
    a.items.length === b.items.length && a.items.every((entry, index) => {
      const other = b.items[index];
      return other !== undefined && entry.fundingId === other.fundingId &&
        entry.amountYer === other.amountYer && entry.postedAt === other.postedAt &&
        entry.reversesFundingId === other.reversesFundingId;
    });
}

// One presentation owner for the balance and its confirmed history.
export function createWalletLifecycle(readers: Readers, publish: (view: WalletView) => void) {
  let view = emptyWalletView;
  let firstPage: CustomerFundingHistory | undefined;
  let stopped = false;
  let current: Work | undefined;
  let expiry: Timer | undefined;
  let expiryGeneration = 0;

  function update(next: WalletView) {
    view = Object.freeze(next);
    publish(view);
  }
  function clearExpiry() {
    expiryGeneration++;
    clearTimeout(expiry);
    expiry = undefined;
  }
  function retire(work: Work) {
    if (current !== work) return false;
    current = undefined;
    clearTimeout(work.timer);
    return true;
  }
  function hide(kind?: Denied["kind"]) {
    const previous = current;
    if (previous) retire(previous);
    firstPage = undefined;
    clearExpiry();
    // Remove authority and publish before abort callbacks can re-enter.
    try { update(kind ? { ...emptyWalletView, balance: { kind } } : emptyWalletView); }
    finally { previous?.controller.abort(); }
  }
  function scheduleExpiry(at: number) {
    clearExpiry();
    const generation = expiryGeneration;
    expiry = setTimeout(() => {
      if (stopped || generation !== expiryGeneration) return;
      if (at > Date.now()) scheduleExpiry(at);
      else hide("signed-out");
    }, Math.min(2_147_483_647, Math.max(0, at - Date.now())));
  }
  function verifiedUntil() {
    if (view.balance?.kind !== "ready") return 0;
    return Math.min(view.balance.expiresAt,
      view.history?.kind === "ready" ? view.history.expiresAt : view.balance.expiresAt);
  }
  function validExpiry(at: number) {
    return Number.isFinite(at) && at > Date.now();
  }
  function visible(expected: WalletView) {
    if (stopped || !readers.active() || expected !== view) return emptyWalletView;
    return view.balance?.kind === "ready" && !validExpiry(verifiedUntil()) ? signedOutView : view;
  }

  function reserve(timeout: (work: Work) => void) {
    const previous = current;
    if (previous) retire(previous);
    const work: Work = { controller: new AbortController(), deadline: performance.now() + readBudget };
    current = work;
    work.timer = setTimeout(() => timeout(work), readBudget);
    return { work, previous };
  }
  function isCurrent(work: Work) {
    return !stopped && work === current && !work.controller.signal.aborted && readers.active();
  }
  function admit(work: Work, timeout: (work: Work) => void) {
    if (!isCurrent(work)) return false;
    if (performance.now() < work.deadline) return true;
    timeout(work);
    return false;
  }

  function refresh(silent: boolean, actor?: string) {
    if (stopped) return;
    if (!readers.active()) { hide(); return; }
    if (silent && current) return;
    const retainPrevious = silent && view.balance?.kind === "ready";
    if (retainPrevious && !validExpiry(verifiedUntil())) {
      hide("signed-out");
      return;
    }
    function timeout(work: Work) {
      if (isCurrent(work)) hide("unavailable");
    }
    const { work, previous } = reserve(timeout);
    try {
      if (!silent) {
        clearExpiry();
        firstPage = undefined;
        update(emptyWalletView);
      }
    } finally {
      previous?.controller.abort();
    }
    void (async () => {
      try {
        if (!admit(work, timeout)) return;
        const balance = await readers.readBalance(work.controller.signal, actor);
        if (!admit(work, timeout)) return;
        if (balance.kind !== "ready") { hide(balance.kind); return; }
        if ((actor !== undefined && actor !== balance.balance.actorId) ||
            !validExpiry(balance.expiresAt) ||
            (retainPrevious && !validExpiry(verifiedUntil()))) {
          hide("signed-out");
          return;
        }
        if (!retainPrevious) {
          scheduleExpiry(balance.expiresAt);
          update({ ...emptyWalletView, balance });
        }
        if (!admit(work, timeout)) return;
        const history = await readers.readHistory(work.controller.signal, undefined, balance.balance.actorId);
        if (!admit(work, timeout)) return;
        if (history.kind !== "ready") { hide(history.kind); return; }
        const until = Math.min(balance.expiresAt, history.expiresAt);
        if (history.history.actorId !== balance.balance.actorId || !validExpiry(until) ||
            !validExpiry(verifiedUntil())) {
          hide("signed-out");
          return;
        }
        const prior = view.history;
        const retain = silent && firstPage !== undefined && prior?.kind === "ready" &&
          (prior.history.items.length > firstPage.items.length ||
            prior.history.nextCursor !== firstPage.nextCursor) &&
          sameFirstPage(firstPage, history.history);
        const confirmed = retain
          ? { ...prior, expiresAt: Math.min(prior.expiresAt, history.expiresAt) }
          : history;
        if (!admit(work, timeout)) return;
        retire(work);
        firstPage = history.history;
        scheduleExpiry(Math.min(balance.expiresAt, confirmed.expiresAt));
        update({ balance, history: confirmed, loadingMore: false, moreError: retain && view.moreError });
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
    const actor = balance.balance.actorId;
    if (history.history.actorId !== actor || !validExpiry(verifiedUntil())) {
      hide("signed-out");
      return;
    }
    function failed(work: Work) {
      if (!isCurrent(work)) return;
      if (!validExpiry(verifiedUntil())) { hide("signed-out"); return; }
      retire(work);
      try { update({ ...view, loadingMore: false, moreError: true }); }
      finally { work.controller.abort(); }
    }
    const { work } = reserve(failed);
    update({ ...view, loadingMore: true, moreError: false });
    void (async () => {
      try {
        if (!admit(work, failed)) return;
        const next = await readers.readHistory(work.controller.signal, cursor, actor);
        if (!admit(work, failed)) return;
        if (next.kind === "signed-out") { hide("signed-out"); return; }
        if (next.kind !== "ready") { failed(work); return; }
        const until = Math.min(balance.expiresAt, history.expiresAt, next.expiresAt);
        if (next.history.actorId !== actor || !validExpiry(until)) {
          hide("signed-out");
          return;
        }
        const combined = mergeCustomerFundingHistory(history.history, next.history);
        if (!admit(work, failed)) return;
        retire(work);
        scheduleExpiry(until);
        update({
          balance,
          history: { kind: "ready", history: combined, expiresAt: Math.min(history.expiresAt, next.expiresAt) },
          loadingMore: false, moreError: false,
        });
      } catch {
        failed(work);
      }
    })();
  }

  const interval = setInterval(() => refresh(true, view.balance?.kind === "ready" ? view.balance.balance.actorId : undefined), pollInterval);
  return {
    visible,
    sync: () => refresh(false),
    refresh(expected: WalletView) {
      if (expected !== view || stopped || !readers.active()) return;
      if (view.balance?.kind === "ready" && !validExpiry(verifiedUntil())) { hide("signed-out"); return; }
      refresh(false, view.balance?.kind === "ready" ? view.balance.balance.actorId : undefined);
    },
    loadMore,
    hide: () => hide(),
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(interval);
      hide();
    },
  };
}
