import { type CaptainStanding, captainStandingFrom } from "@bthwani/dsh";
import {
  type CaptainPersonalFundingBalance, isolatedNativeWltOrigin, parseCaptainPersonalFundingBalance,
  readCurrentCaptainPersonalFunding, WltReadError,
} from "@bthwani/wlt";
import { createCaptainAccessLifetime } from "../access/access-lifetime.ts";
import type { withVerifiedCaptainOwner } from "../access/admission-transport";

type Receipt = Readonly<{ value: CaptainPersonalFundingBalance; expiresAt: number }>;
type Reader = (expected: CaptainStanding, signal: AbortSignal) => Promise<Receipt>;
type NativeConfig = Readonly<{
  platform: string;
  development: boolean;
  identityOrigin: string | undefined;
  wltOrigin: string | undefined;
}>;

export async function readCaptainWallet(
  expected: CaptainStanding, signal: AbortSignal, config: NativeConfig,
  withOwner: typeof withVerifiedCaptainOwner,
): Promise<Receipt> {
  signal.throwIfAborted();
  // The installed development client uses the approved ADB reverse ports;
  // no device-class heuristic, credential storage or substitute session here.
  const origin = isolatedNativeWltOrigin(config.platform, undefined,
    config.identityOrigin, config.wltOrigin, config.development, "read");
  if (!origin) throw new WltReadError(503);
  return withOwner(signal, expected, false, (_dsh, bearer, actorId, lifetime) =>
    readCurrentCaptainPersonalFunding(origin, bearer, actorId, lifetime));
}

type Ready = Readonly<{
  kind: "ready";
  balance: Readonly<CaptainPersonalFundingBalance>;
  expiresAt: number;
  refreshing: boolean;
}>;
export type CaptainWalletView = Ready | Readonly<{ kind: "checking" | "unavailable" }>;
const checking = Object.freeze({ kind: "checking" } as const);

/** Presentation only. Reuse the Captain access lifetime and verified owner
 * handoff; never keep financial data through inactivity, expiry or denial. */
export function createCaptainWalletAccess(standing: CaptainStanding, read: Reader) {
  const expected = Object.freeze(captainStandingFrom(standing, standing.actorId));
  let snapshot: CaptainWalletView = checking;
  const listeners = new Set<() => void>();
  const lifetime = createCaptainAccessLifetime(true, () => publish(checking),
    visit => { void check(visit); }, visit => { void check(visit); });

  function publish(next: CaptainWalletView) {
    if (snapshot === next) return;
    snapshot = next;
    for (const notify of listeners) notify();
  }
  function getSnapshot(): CaptainWalletView {
    return snapshot.kind === "ready" && snapshot.expiresAt <= Date.now() ? checking : snapshot;
  }
  function rejectRead() {
    lifetime.clearExpiry();
    publish(Object.freeze({ kind: "unavailable" }));
  }
  // Every displayed receipt retains its own original expiry, including while
  // a same-actor foreground read is pending. A new read cannot extend it.
  function publishReady(visit: object, next: Ready) {
    lifetime.scheduleExpiry(visit, next.expiresAt, () => {
      if (snapshot !== next) return;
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
          publishReady(visit, Object.freeze({ ...prior, refreshing: true }));
        } else {
          lifetime.clearExpiry();
          publish(checking);
        }
      },
      async task(signal) {
        const result = await read(expected, signal);
        signal.throwIfAborted();
        const balance = Object.freeze(parseCaptainPersonalFundingBalance(result.value));
        if (balance.actorId !== expected.actorId || !Number.isSafeInteger(result.expiresAt) ||
            result.expiresAt <= Date.now()) throw new WltReadError(502);
        return Object.freeze({ kind: "ready" as const, balance, expiresAt: result.expiresAt, refreshing: false });
      },
      success(next) {
        if (next.expiresAt <= Date.now()) { rejectRead(); return; }
        publishReady(visit, next);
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
      if (!visit || previous !== getSnapshot() || previous.kind === "checking" ||
          (previous.kind === "ready" && previous.refreshing)) return;
      void check(visit);
    },
  };
}
