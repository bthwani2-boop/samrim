import { readBrowserMerchantDSHStanding } from "@bthwani/dsh";
import { createBrowserIdentitySession, IdentityClientError, identitySessionClock } from "@bthwani/identity";
import { merchantBrowserOrigins } from "./browser-owner-configuration.ts";
import { type MerchantSession, requireMerchantBrowserSession } from "./entry-access.ts";

export async function readBrowserAdmission(signal: AbortSignal): Promise<{ enabled: boolean; session: MerchantSession | null }> {
  const identity = createBrowserIdentitySession(merchantBrowserOrigins().identity, "merchant");
  if (!identity.configured()) return { enabled: false, session: null };
  const state = await identity.renew(signal);
  if (state.renewalRequired) throw new IdentityClientError(409, "SIGN_OUT_REQUIRED");
  return { enabled: state.enabled, session: state.session };
}

export async function readBrowserStanding(actorId: string, signal: AbortSignal, session?: MerchantSession) {
  const admitted = requireMerchantBrowserSession(actorId, session, () => new IdentityClientError(409, "MERCHANT_CONTEXT_CHANGED"));
  const { identity, dsh } = merchantBrowserOrigins();
  const receipt = await readBrowserMerchantDSHStanding(identity, dsh, admitted, signal);
  signal.throwIfAborted();
  requireMerchantBrowserSession(actorId, session, () => new IdentityClientError(0, "OWNER_RESPONSE_STALE"));
  if (!session || receipt.expiresAt <= identitySessionClock(session)()) throw new IdentityClientError(0, "OWNER_RESPONSE_STALE");
  return receipt;
}

export async function signOutBrowserAdmission(signal: AbortSignal, expectedActorId: string | null, familyId?: string): Promise<void> {
  if (expectedActorId === null && familyId === undefined) return createBrowserIdentitySession(merchantBrowserOrigins().identity, "merchant").leave(signal, null);
  if (expectedActorId === null || familyId === undefined) throw new IdentityClientError(409, "MERCHANT_CONTEXT_CHANGED");
  return createBrowserIdentitySession(merchantBrowserOrigins().identity, "merchant").leave(signal, { actorId: expectedActorId, familyId });
}
