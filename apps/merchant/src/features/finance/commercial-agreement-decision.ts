import { createBrowserMerchantAgreement, recordIsolatedMerchantAgreementDecision, WltDecisionError, WltReadError } from "@bthwani/wlt";
import { Platform } from "react-native";
import { withNativeMerchantSession } from "../access/admission-transport";
import { merchantBrowserOrigins } from "../access/browser-owner-configuration.ts";
import { type MerchantSession, requireMerchantBrowserSession } from "../access/entry-access";
import { merchantOwnerConfiguration } from "../access/owner-configuration";
import { mutationRecoveryStorage as port } from "../mutation-recovery/recovery-storage";
import { type DecisionDraft, type MerchantDecision, submitAgreementDecision } from "./commercial-agreement-recovery";


async function send(actorId: string, storeId: string, command: MerchantDecision, signal: AbortSignal, admitted: () => boolean, session?: MerchantSession) {
  if (!admitted() || signal.aborted) throw new WltDecisionError("NOT_SENT", 403);
  if (Platform.OS === "web") {
    let owner: ReturnType<typeof createBrowserMerchantAgreement>;
    try {
      const { identity, wlt, surfaceAdmitted } = merchantBrowserOrigins();
      if (!surfaceAdmitted) throw new WltReadError(401);
      owner = createBrowserMerchantAgreement(identity, wlt, requireMerchantBrowserSession(actorId, session, () => new WltReadError(401)));
    } catch (failure) {
      if (failure instanceof WltReadError) throw new WltDecisionError("NOT_SENT", failure.status);
      throw failure;
    }
    await owner.decide(storeId, command, signal, admitted);
    return;
  }
  if (!merchantOwnerConfiguration.wltOrigin) throw new WltDecisionError("NOT_SENT", 503);
  await withNativeMerchantSession("wlt", signal, (bearer, origin) => {
    if (!admitted()) throw new WltDecisionError("NOT_SENT", 403);
    return recordIsolatedMerchantAgreementDecision(origin, bearer, storeId, command, signal);
  }, actorId, true);
}

export function submitMerchantAgreementDecision(actorId: string, storeId: string, draft: DecisionDraft,
  signal: AbortSignal, admitted: () => boolean, session?: MerchantSession) {
  return submitAgreementDecision(port, actorId, storeId, draft, admitted, command => send(actorId, storeId, command, signal, admitted, session));
}
