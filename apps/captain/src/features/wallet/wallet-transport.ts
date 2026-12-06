import type { CaptainStanding } from "@bthwani/dsh";
import { decodeFundingHistoryCursor, type FundingHistory, isolatedNativeWltOrigin, readCurrentCaptainPersonalFunding, readCurrentCaptainPersonalFundingTransactions, WltReadError } from "@bthwani/wlt";
import type { withVerifiedCaptainOwner } from "../access/admission-transport";
import type { CaptainSessionView } from "../access/captain-session.ts";
import type { Receipt, WalletReadback } from "./wallet-access.ts";

type NativeConfig = Readonly<{
  platform: string;
  development: boolean;
  identityOrigin: string | undefined;
  wltOrigin: string | undefined;
}>;

function requireOrigin(config: NativeConfig, signal: AbortSignal) {
  signal.throwIfAborted();
  const origin = isolatedNativeWltOrigin(config.platform, undefined,
    config.identityOrigin, config.wltOrigin, config.development);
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
  decodeFundingHistoryCursor(cursor, 400);
  return withOwner(signal, expected, false, (_dsh, bearer, actorId, lifetime) =>
    readCurrentCaptainPersonalFundingTransactions(origin, bearer, actorId, lifetime, cursor));
}

export function createCaptainWalletReaders(_session: CaptainSessionView, _familyId: string | undefined,
  config: NativeConfig, withOwner: typeof withVerifiedCaptainOwner) {
  return {
    read: (expected: CaptainStanding, signal: AbortSignal) => readCaptainWallet(expected, signal, config, withOwner),
    page: (expected: CaptainStanding, cursor: string, signal: AbortSignal) => readCaptainFundingPage(expected, cursor, signal, config, withOwner),
  };
}
