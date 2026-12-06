import type { CaptainStanding } from "@bthwani/dsh";
import { createBrowserWallet, decodeFundingHistoryCursor } from "@bthwani/wlt";
import { withCurrentBrowserCaptain } from "../access/browser-standing-access.ts";
import { type CaptainSessionView, captainSessionClock } from "../access/captain-session.ts";
import { captainOwnerConfiguration } from "../access/owner-configuration.ts";

const { identityOrigin, wltOrigin } = captainOwnerConfiguration("web");

export function createCaptainWalletReaders(session: CaptainSessionView, familyId: string | undefined) {
  captainSessionClock(session);
  return {
    read(expected: CaptainStanding, signal: AbortSignal) {
      return withCurrentBrowserCaptain(signal, expected, session, familyId, false, async initiating => {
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
      return withCurrentBrowserCaptain(signal, expected, session, familyId, false,
        initiating => createBrowserWallet(identityOrigin, wltOrigin, initiating).history(signal, cursor));
    },
  };
}
