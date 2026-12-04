import { type CaptainStanding, captainStandingFrom } from "@bthwani/dsh";
import {
  type CaptainPersonalFundingBalance, type FundingHistory, isolatedNativeWltOrigin,
  mergeFundingHistory, parseCaptainPersonalFundingBalance, parseFundingHistory,
  readCurrentCaptainPersonalFunding, readCurrentCaptainPersonalFundingTransactions,
  sameFundingHistoryPage, WltReadError,
} from "@bthwani/wlt";
import { createCaptainAccessLifetime } from "../access/access-lifetime.ts";
import type { withVerifiedCaptainOwner } from "../access/admission-transport";

type WalletReadback = Readonly<{ actorId: string; balance: CaptainPersonalFundingBalance; history: FundingHistory }>;
type Receipt<T> = Readonly<{ value: T; expiresAt: number }>;
type Reader = (expected: CaptainStanding, signal: AbortSignal) => Promise<Receipt<WalletReadback>>;
type PageReader = (expected: CaptainStanding, cursor: string, signal: AbortSignal) => Promise<Receipt<FundingHistory>>;
type NativeConfig = Readonly<{
  platform: string;
  development: boolean;
  identityOrigin: string | undefined;
  wltOrigin: string | undefined;
}>;

function requireOrigin(config: NativeConfig, signal: AbortSignal) {
  signal.throwIfAborted();
  const origin = isolatedNativeWltOrigin(config.platform, undefined,
    config.identityOrigin, config.wltOrigin, config.development, "read");
  if (!origin) throw new WltReadError(503);
  return origin;
}

export async function readCaptainWallet(
  expected: CaptainStanding, signal: AbortSignal, config: NativeConfig,
  withOwner: typeof withVerifiedCaptainOwner,
): Promise<Receipt<WalletReadback>> {
  const origin = requireOrigin(config, signal);
  return withOwner(signal, expected, false, async (_dsh, bearer, actorId, lifetime) => {
    const [balance, history] = await Promise.all([
      readCurrentCaptainPersonalFunding(origin, bearer, actorId, lifetime),
      readCurrentCaptainPersonalFundingTransactions(origin, bearer, actorId, lifetime),
    ]);
    return { actorId, balance, history };
  });
}

export async function readCaptainFundingPage(
  expected: CaptainStanding, cursor: string, signal: AbortSignal, config: NativeConfig,
  withOwner: typeof withVerifiedCaptainOwner,
): Promise<Receipt<FundingHistory>> {
  const origin = requireOrigin(config, signal);
  return withOwner(signal, expected, false, (_dsh, bearer, actorId, lifetime) =>
    readCurrentCaptainPersonalFundingTransactions(origin, bearer, actorId, lifetime, cursor));
}

type Ready = Readonly<{
  kind: "ready";
  balance: Readonly<CaptainPersonalFundingBalance>;
  history: FundingHistory;
  expiresAt: number;
  refreshing: boolean;
  loadingMore: boolean;
}>;
export type CaptainWalletView = Ready | Readonly<{ kind: "checking" | "unavailable" }>;
const checking = Object.freeze({ kind: "checking" } as const);

/** One verified presentation lifetime. Never retain money data across visits,
 * expiry or denial; owner history and cursor rules belong to WLT. */
export function createCaptainWalletAccess(standing: CaptainStanding, read: Reader, readPage: PageReader) {
  const expected = Object.freeze(captainStandingFrom(standing, standing.actorId));
  let snapshot: CaptainWalletView = checking;
  let firstPage: FundingHistory | undefined;
  const listeners = new Set<() => void>();
  const lifetime = createCaptainAccessLifetime(true, () => {
    firstPage = undefined;
    publish(checking);
  }, visit => { void check(visit); }, visit => { void check(visit); });

  function publish(next: CaptainWalletView) {
    if (snapshot === next) return;
    snapshot = next;
    for (const notify of listeners) notify();
  }
  function currentExpiry(at: number) {
    return Number.isSafeInteger(at) && at > Date.now();
  }
  function getSnapshot(): CaptainWalletView {
    return snapshot.kind === "ready" && !currentExpiry(snapshot.expiresAt) ? checking : snapshot;
  }
  function rejectRead() {
    firstPage = undefined;
    lifetime.clearExpiry();
    publish(Object.freeze({ kind: "unavailable" }));
  }
  function publishReady(visit: object, next: Ready) {
    lifetime.scheduleExpiry(visit, next.expiresAt, () => {
      if (snapshot !== next) return;
      firstPage = undefined;
      publish(checking);
      void check(visit);
    });
    publish(next);
  }
  function check(visit: object) {
    return lifetime.run(visit, {
      timeout: 20_000,
      start() {
        const prior = getSnapshot();
        if (prior.kind === "ready") {
          publishReady(visit, Object.freeze({ ...prior, refreshing: true, loadingMore: false }));
        } else {
          firstPage = undefined;
          lifetime.clearExpiry();
          publish(checking);
        }
      },
      async task(signal) {
        const result = await read(expected, signal);
        signal.throwIfAborted();
        const balance = Object.freeze(parseCaptainPersonalFundingBalance(result.value.balance));
        const history = parseFundingHistory(result.value.history);
        if (result.value.actorId !== expected.actorId || balance.actorId !== expected.actorId ||
            history.actorId !== expected.actorId || !currentExpiry(result.expiresAt)) throw new WltReadError(502);
        return { balance, history, expiresAt: result.expiresAt };
      },
      success(next) {
        if (!currentExpiry(next.expiresAt)) { rejectRead(); return; }
        const prior = getSnapshot();
        const retain = prior.kind === "ready" && firstPage !== undefined &&
          prior.history.items.length > firstPage.items.length && sameFundingHistoryPage(firstPage, next.history);
        firstPage = next.history;
        publishReady(visit, Object.freeze({
          kind: "ready", balance: next.balance, history: retain ? prior.history : next.history,
          expiresAt: retain ? Math.min(prior.expiresAt, next.expiresAt) : next.expiresAt,
          refreshing: false, loadingMore: false,
        }));
      },
      failure: rejectRead,
      timeoutReached: rejectRead,
    });
  }
  function loadMore(previous: CaptainWalletView) {
    const visit = lifetime.capture();
    if (!visit || previous !== getSnapshot() || previous.kind !== "ready" ||
        previous.refreshing || previous.loadingMore || lifetime.busy() ||
        !previous.history.hasMore || previous.history.nextCursor === null) return;
    const cursor = previous.history.nextCursor;
    const pending: Ready = Object.freeze({ ...previous, loadingMore: true });
    void lifetime.run(visit, {
      timeout: 20_000,
      start() { publishReady(visit, pending); },
      async task(signal) {
        const result = await readPage(expected, cursor, signal);
        signal.throwIfAborted();
        if (result.value.actorId !== expected.actorId || !currentExpiry(result.expiresAt) ||
            !currentExpiry(previous.expiresAt)) throw new WltReadError(502);
        const history = mergeFundingHistory(previous.history, parseFundingHistory(result.value, cursor));
        return { history, expiresAt: Math.min(previous.expiresAt, result.expiresAt) };
      },
      success(next) {
        if (snapshot !== pending || !currentExpiry(next.expiresAt)) { rejectRead(); return; }
        publishReady(visit, Object.freeze({ ...previous, ...next, loadingMore: false }));
      },
      failure: rejectRead,
      timeoutReached: rejectRead,
    });
  }
  return {
    getSnapshot,
    getServerSnapshot: () => checking,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
    focus: lifetime.focus,
    refresh(previous: CaptainWalletView) {
      const visit = lifetime.capture();
      if (!visit || previous !== getSnapshot() || previous.kind === "checking" || lifetime.busy() ||
          (previous.kind === "ready" && (previous.refreshing || previous.loadingMore))) return;
      void check(visit);
    },
    loadMore,
  };
}
