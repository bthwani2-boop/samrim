import { isPublicId } from "@bthwani/dsh";
import { mobileRecoveryStorage as port } from "@bthwani/expo-experience/recovery-storage";
import { identitySessionClock, identitySessionExpiryMilliseconds, resolveIdentityBrowserOrigin } from "@bthwani/identity";
import { type CommercialAgreementReview, createBrowserMerchantAgreement, readOwnedMerchantCommercialAgreementReview, recordIsolatedMerchantAgreementDecision, resolveWltBrowserOrigin, WltDecisionError, WltReadError } from "@bthwani/wlt";
import { Platform } from "react-native";
import { withNativeMerchantSession } from "../access/admission-transport";
import { type MerchantSession, merchantSessionRemaining, requireMerchantBrowserSession } from "../access/entry-access";
import { merchantOwnerConfiguration } from "../access/owner-configuration";
import { type DecisionDraft, submitAgreementDecision } from "./commercial-agreement-recovery";

// One feature transport selects the existing WLT SDK and original Identity
// admission. WLT alone owns terms, authorization and the financial effect.
function admitAgreement(actorId: string, storeId: string, session?: MerchantSession) {
  if (!actorId || !isPublicId(storeId)) throw new WltReadError(400);
  const expiresAt = session && session.actorId === actorId && session.role === "merchant"
    ? identitySessionExpiryMilliseconds(session.sessionExpiresAt) : null;
  if (!session || expiresAt === null || merchantSessionRemaining(session) <= 0) throw new WltReadError(401);
  if (Platform.OS === "web") {
    const identity = resolveIdentityBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN);
    const wlt = resolveWltBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_WLT_ORIGIN);
    const browser = createBrowserMerchantAgreement(identity, wlt, requireMerchantBrowserSession(actorId, session, () => new WltReadError(401)));
    return { session, expiresAt, browser };
  }
  if (!merchantOwnerConfiguration.wltOrigin) throw new WltReadError(503);
  return { session, expiresAt, browser: null };
}

export async function readMerchantCommercialAgreement(actorId: string, storeId: string, signal: AbortSignal, session?: MerchantSession): Promise<{ value: CommercialAgreementReview; expiresAt: number }> {
  const owner = admitAgreement(actorId, storeId, session);
  signal.throwIfAborted();
  const current = () => {
    signal.throwIfAborted();
    if (merchantSessionRemaining(owner.session) <= 0) throw new WltReadError(401);
  };
  const receipt = owner.browser ? await owner.browser.review(storeId, signal) :
    await withNativeMerchantSession("wlt", signal, (bearer, origin) => {
      current();
      return readOwnedMerchantCommercialAgreementReview(origin, bearer, storeId, signal);
    }, actorId);
  current();
  const expiresAt = Math.min(owner.expiresAt, receipt.expiresAt);
  if (!Number.isFinite(expiresAt) || expiresAt <= identitySessionClock(owner.session)()) throw new WltReadError(401);
  return { value: receipt.value, expiresAt };
}

export async function submitMerchantAgreementDecision(actorId: string, storeId: string, draft: DecisionDraft,
  signal: AbortSignal, admitted: () => boolean, session?: MerchantSession) {
  if (signal.aborted || !admitted()) throw new WltDecisionError("NOT_SENT", 403);
  let owner: ReturnType<typeof admitAgreement>;
  try { owner = admitAgreement(actorId, storeId, session); }
  catch (failure) {
    if (failure instanceof WltReadError) throw new WltDecisionError("NOT_SENT", failure.status);
    throw failure;
  }
  const current = () => !signal.aborted && admitted() && merchantSessionRemaining(owner.session) > 0;
  return submitAgreementDecision(port, actorId, storeId, draft, current, async command => {
    if (!current()) throw new WltDecisionError("NOT_SENT", 403);
    if (owner.browser) {
      await owner.browser.decide(storeId, command, signal, current);
      return;
    }
    await withNativeMerchantSession("wlt", signal, (bearer, origin) => {
      if (!current()) throw new WltDecisionError("NOT_SENT", 403);
      return recordIsolatedMerchantAgreementDecision(origin, bearer, storeId, command, signal);
    }, actorId, true);
  });
}
