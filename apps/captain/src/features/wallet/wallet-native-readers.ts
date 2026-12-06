import type { CaptainStanding } from "@bthwani/dsh";
import { decodeFundingHistoryCursor, isolatedNativeWltOrigin, readCurrentCaptainPersonalFunding, readCurrentCaptainPersonalFundingTransactions, WltReadError } from "@bthwani/wlt";
import type { withVerifiedCaptainOwner } from "../access/admission-transport";
import { type CaptainSessionView, captureCaptainSession } from "../access/captain-session.ts";

type NativeConfig = Readonly<{
  platform: string;
  development: boolean;
  identityOrigin: string | undefined;
  wltOrigin: string | undefined;
}>;

/** Native WLT reads are bound to the initiating Captain view. Identity and
 * DSH still own credential and standing admission; WLT owns financial truth. */
export function createNativeCaptainWalletReaders(session: CaptainSessionView, familyId: string | undefined,
  config: NativeConfig, withOwner: typeof withVerifiedCaptainOwner) {
  const initiating = captureCaptainSession(session)?.session ?? null;
  const origin = isolatedNativeWltOrigin(config.platform, undefined, config.identityOrigin, config.wltOrigin, config.development);
  async function execute<T extends { actorId: string }>(expected: CaptainStanding, signal: AbortSignal,
    read: (origin: string, bearer: string, actor: string, lifetime: AbortSignal) => Promise<T>) {
    signal.throwIfAborted();
    if (!origin) throw new WltReadError(503);
    return withOwner(signal, expected, initiating, familyId, false,
      (_dsh, bearer, actor, lifetime) => read(origin, bearer, actor, lifetime));
  }
  return {
    read(expected: CaptainStanding, signal: AbortSignal) {
      return execute(expected, signal, async (target, bearer, actor, lifetime) => {
        const [balance, history] = await Promise.all([
          readCurrentCaptainPersonalFunding(target, bearer, actor, lifetime),
          readCurrentCaptainPersonalFundingTransactions(target, bearer, actor, lifetime),
        ]);
        return { actorId: actor, balance, history };
      });
    },
    async page(expected: CaptainStanding, cursor: string, signal: AbortSignal) {
      signal.throwIfAborted();
      decodeFundingHistoryCursor(cursor, 400);
      return execute(expected, signal, (target, bearer, actor, lifetime) =>
        readCurrentCaptainPersonalFundingTransactions(target, bearer, actor, lifetime, cursor));
    },
  };
}
