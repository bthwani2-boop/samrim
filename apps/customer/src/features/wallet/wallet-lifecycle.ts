import type { CustomerFundingHistory, CustomerWalletBalance } from "@bthwani/wlt";

type Denied = { kind: "signed-out" | "unavailable" };
type Balance = { kind: "ready"; balance: CustomerWalletBalance; expiresAt: number } | Denied;
type History = { kind: "ready"; history: CustomerFundingHistory; expiresAt: number } | Denied;
export type WalletView = {
  balance: Balance | null;
  history: History | null;
  loadingMore: boolean;
  moreError: boolean;
};

type Readers = {
  active: () => boolean;
  readBalance: (signal: AbortSignal, actor?: string) => Promise<Balance>;
  readHistory: (signal: AbortSignal, cursor?: string, actor?: string) => Promise<History>;
};
type Timer = ReturnType<typeof setTimeout>;
type Work = { controller: AbortController; deadline: number; timer?: Timer };

export const emptyWalletView: WalletView = {
  balance: null, history: null, loadingMore: false, moreError: false,
};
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

// Owner receipts and the monotonic request budget are independent. A timer
// releases stalled work; it does not certify that a result arrived in time.
export function createWalletLifecycle(readers: Readers, publish: (view: WalletView) => void) {
  let view = emptyWalletView;
  let firstPage: CustomerFundingHistory | undefined;
  let stopped = false;
  let refreshWork: Work | undefined;
  let moreWork: Work | undefined;
  let expiry: Timer | undefined;
  let expiryGeneration = 0;

  function update(next: WalletView) {
    view = next;
    publish(next);
  }
  function release(work: Work | undefined) {
    if (work) clearTimeout(work.timer);
  }
  function cancel(work: Work | undefined) {
    release(work);
    work?.controller.abort();
  }
  function clearExpiry() {
    expiryGeneration++;
    clearTimeout(expiry);
    expiry = undefined;
  }
  function hide(kind?: Denied["kind"]) {
    const previousRefresh = refreshWork;
    const previousMore = moreWork;
    refreshWork = moreWork = undefined;
    firstPage = undefined;
    clearExpiry();
    cancel(previousRefresh);
    cancel(previousMore);
    update(kind ? { ...emptyWalletView, balance: { kind } } : emptyWalletView);
  }
  function scheduleExpiry(at: number) {
    clearExpiry();
    const generation = expiryGeneration;
    expiry = setTimeout(() => {
      if (!stopped && generation === expiryGeneration) hide("signed-out");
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

  function beginWork(): Work {
    return { controller: new AbortController(), deadline: performance.now() + readBudget };
  }
  function isCurrent(work: Work, activeWork: Work | undefined) {
    return !stopped && work === activeWork && !work.controller.signal.aborted && readers.active();
  }
  function admit(work: Work, activeWork: Work | undefined, timeout: () => void) {
    if (!isCurrent(work, activeWork)) return false;
    if (performance.now() < work.deadline) return true;
    timeout();
    return false;
  }
  function arm(work: Work, timeout: () => void) {
    work.timer = setTimeout(timeout, Math.max(0, Math.ceil(work.deadline - performance.now())));
  }

  function refresh(silent = false) {
    if (stopped) return;
    if (!readers.active()) { hide(); return; }
    if (silent && (refreshWork || moreWork)) return;
    if (!silent) hide();
    if (view.balance?.kind === "ready" && !validExpiry(verifiedUntil())) {
      hide("signed-out");
      return;
    }
    const previousActor = view.balance?.kind === "ready" ? view.balance.balance.actorId : undefined;
    const work = beginWork();
    refreshWork = work;
    const current = () => isCurrent(work, refreshWork);
    const timeout = () => {
      if (current()) hide("unavailable");
    };
    const accept = () => admit(work, refreshWork, timeout);
    arm(work, timeout);
    void (async () => {
      try {
        if (!accept()) return;
        const balance = await readers.readBalance(work.controller.signal, previousActor);
        if (!accept()) return;
        if (balance.kind !== "ready") { hide(balance.kind); return; }
        if ((previousActor !== undefined && previousActor !== balance.balance.actorId) ||
            !validExpiry(balance.expiresAt) ||
            (previousActor !== undefined && !validExpiry(verifiedUntil()))) {
          hide("signed-out");
          return;
        }
        if (!previousActor) {
          scheduleExpiry(balance.expiresAt);
          update({ ...emptyWalletView, balance });
        }
        if (!accept()) return;
        const history = await readers.readHistory(work.controller.signal, undefined, balance.balance.actorId);
        if (!accept()) return;
        if (history.kind !== "ready") { hide(history.kind); return; }
        const until = Math.min(balance.expiresAt, history.expiresAt);
        if (history.history.actorId !== balance.balance.actorId || !validExpiry(until) ||
            !validExpiry(verifiedUntil())) {
          hide("signed-out");
          return;
        }
        const previous = view.history;
        const retain = silent && firstPage !== undefined && previous?.kind === "ready" &&
          (previous.history.items.length > firstPage.items.length ||
            previous.history.nextCursor !== firstPage.nextCursor) &&
          sameFirstPage(firstPage, history.history);
        const confirmed = retain
          ? { ...previous, expiresAt: Math.min(previous.expiresAt, history.expiresAt) }
          : history;
        firstPage = history.history;
        scheduleExpiry(Math.min(balance.expiresAt, confirmed.expiresAt));
        update({ balance, history: confirmed, loadingMore: false, moreError: retain && view.moreError });
      } catch {
        timeout();
      } finally {
        if (refreshWork === work) {
          refreshWork = undefined;
          release(work);
        }
      }
    })();
  }

  function loadMore() {
    if (stopped || !readers.active() || refreshWork || moreWork ||
        view.balance?.kind !== "ready" || view.history?.kind !== "ready") return;
    const { balance, history } = view;
    const cursor = history.history.nextCursor;
    if (!cursor) return;
    const actor = balance.balance.actorId;
    if (history.history.actorId !== actor || !validExpiry(verifiedUntil())) {
      hide("signed-out");
      return;
    }
    const work = beginWork();
    moreWork = work;
    const current = () => isCurrent(work, moreWork);
    function failed() {
      if (!current()) return;
      if (!validExpiry(verifiedUntil())) { hide("signed-out"); return; }
      moreWork = undefined;
      cancel(work);
      update({ ...view, loadingMore: false, moreError: true });
    }
    const accept = () => admit(work, moreWork, failed);
    arm(work, failed);
    update({ ...view, loadingMore: true, moreError: false });
    void (async () => {
      try {
        if (!accept()) return;
        const next = await readers.readHistory(work.controller.signal, cursor, actor);
        if (!accept()) return;
        if (next.kind === "signed-out") { hide("signed-out"); return; }
        if (next.kind !== "ready") { failed(); return; }
        const until = Math.min(balance.expiresAt, history.expiresAt, next.expiresAt);
        if (next.history.actorId !== actor || !validExpiry(until)) {
          hide("signed-out");
          return;
        }
        const ids = new Set(history.history.items.map(item => item.fundingId));
        if (next.history.nextCursor === cursor || next.history.items.some(item => ids.has(item.fundingId))) {
          failed();
          return;
        }
        scheduleExpiry(until);
        update({
          balance,
          history: {
            kind: "ready",
            history: { ...next.history, items: [...history.history.items, ...next.history.items] },
            expiresAt: Math.min(history.expiresAt, next.expiresAt),
          },
          loadingMore: false, moreError: false,
        });
      } catch {
        failed();
      } finally {
        if (moreWork === work) {
          moreWork = undefined;
          release(work);
        }
      }
    })();
  }

  const interval = setInterval(() => refresh(true), pollInterval);
  return {
    refresh, loadMore,
    hide: () => hide(),
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(interval);
      hide();
    },
  };
}
