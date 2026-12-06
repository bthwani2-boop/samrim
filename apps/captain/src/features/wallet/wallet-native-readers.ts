import type { CaptainStanding } from "@bthwani/dsh";
import { createIdentityExpiryClock, IdentityClientError, identitySessionExpiryMilliseconds } from "@bthwani/identity";
import { decodeFundingHistoryCursor, isolatedNativeWltOrigin, readCurrentCaptainPersonalFunding, readCurrentCaptainPersonalFundingTransactions, WltReadError } from "@bthwani/wlt";
import type { withVerifiedCaptainOwner } from "../access/admission-transport";
import type { CaptainSessionView } from "../access/captain-session.ts";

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
  const now = createIdentityExpiryClock();
  const { actorId, role, sessionExpiresAt } = session;
  const initialExpiry = identitySessionExpiryMilliseconds(sessionExpiresAt);
  const origin = isolatedNativeWltOrigin(config.platform, undefined, config.identityOrigin, config.wltOrigin, config.development);
  const changed = () => new IdentityClientError(409, "CAPTAIN_CONTEXT_CHANGED");
  function current(expected: CaptainStanding, signal: AbortSignal) {
    signal.throwIfAborted();
    if (familyId !== undefined || role !== "captain" || expected.actorId !== actorId ||
      initialExpiry === null || initialExpiry <= now()) throw changed();
    if (!origin) throw new WltReadError(503);
    return origin;
  }
  async function execute<T extends { actorId: string }>(expected: CaptainStanding, signal: AbortSignal,
    read: (origin: string, bearer: string, actor: string, lifetime: AbortSignal) => Promise<T>) {
    const target = current(expected, signal);
    const receipt = await withOwner(signal, expected, false, (_dsh, bearer, actor, lifetime) => {
      current(expected, lifetime);
      if (actor !== actorId) throw changed();
      return read(target, bearer, actor, lifetime);
    });
    current(expected, signal);
    const expiresAt = Math.min(initialExpiry ?? 0, receipt.expiresAt);
    if (receipt.value.actorId !== actorId || !Number.isFinite(expiresAt) || expiresAt <= now()) throw changed();
    return { value: receipt.value, expiresAt };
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
