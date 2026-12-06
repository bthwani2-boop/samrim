import type { CaptainStanding } from "@bthwani/dsh";
import { resolveIdentityBrowserOrigin } from "@bthwani/identity";
import { createBrowserWallet, decodeFundingHistoryCursor, resolveWltBrowserOrigin } from "@bthwani/wlt";
import { withCurrentBrowserCaptain } from "../access/browser-standing-access.ts";
import { type CaptainSessionView, captureCaptainSession } from "../access/captain-session.ts";

const identityOrigin = resolveIdentityBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN);
const wltOrigin = resolveWltBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_WLT_ORIGIN);

export function createCaptainWalletReaders(session: CaptainSessionView, familyId: string | undefined) {
  const original = captureCaptainSession(session)?.session ?? null;
  return {
    read(expected: CaptainStanding, signal: AbortSignal) {
      return withCurrentBrowserCaptain(signal, expected, original, familyId, false, async initiating => {
        const wallet = createBrowserWallet(identityOrigin, wltOrigin, initiating);
        const [balance, history] = await Promise.all([wallet.captainFunding(signal), wallet.history(signal)]);
        return {
          value: { actorId: initiating.actorId, balance: balance.value, history: history.value },
          expiresAt: Math.min(balance.expiresAt, history.expiresAt),
        };
      });
    },
    async page(expected: CaptainStanding, cursor: string, signal: AbortSignal) {
      signal.throwIfAborted();
      decodeFundingHistoryCursor(cursor, 400);
      return withCurrentBrowserCaptain(signal, expected, original, familyId, false,
        initiating => createBrowserWallet(identityOrigin, wltOrigin, initiating).history(signal, cursor));
    },
  };
}
