import type { CaptainStanding } from "@bthwani/dsh";
import { createBrowserWallet } from "@bthwani/wlt";
import { captainBrowserOwnerConfiguration } from "../access/browser-owner-configuration.ts";
import { withCurrentBrowserCaptain } from "../access/browser-standing-access.ts";
import type { createCaptainWalletReaders as nativeReaders } from "./wallet-transport.ts";

const { identityOrigin, wltOrigin } = captainBrowserOwnerConfiguration;

export const createCaptainWalletReaders: typeof nativeReaders = (session, familyId) => ({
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
  page(expected: CaptainStanding, cursor: string, signal: AbortSignal) {
    return withCurrentBrowserCaptain(signal, expected, session, familyId, false,
      initiating => createBrowserWallet(identityOrigin, wltOrigin, initiating).history(signal, cursor));
  },
});
