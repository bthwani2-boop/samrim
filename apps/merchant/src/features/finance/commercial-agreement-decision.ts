import { DshPublicError } from "@bthwani/dsh";
import { confirmMerchantAgreementDecision, recordIsolatedMerchantAgreementDecision, WltDecisionError } from "@bthwani/wlt";
import { CryptoDigestAlgorithm, digestStringAsync, randomUUID } from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import { withNativeMerchantSession } from "../access/admission-transport";
import type { MerchantSession } from "../access/entry-access";
import { directMerchantAgreement, requestMerchantOwnerDocument, usesDirectMerchantSession } from "../access/merchant-owner-web";
import { merchantNativeConsentOrigin } from "../access/owner-configuration";
import { withMutationRecoveryLock } from "../mutation-recovery/recovery-lock";
import { type DecisionDraft, type MerchantDecision, submitAgreementDecision } from "./commercial-agreement-recovery";

const secure = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
const port = {
  read: async (key: string) => Platform.OS === "web" ? window.localStorage.getItem(key) : SecureStore.getItemAsync(key, secure),
  write: async (key: string, value: string) => {
    if (Platform.OS === "web") window.localStorage.setItem(key, value);
    else await SecureStore.setItemAsync(key, value, secure);
  },
  lock: <T>(key: string, run: () => Promise<T>) => withMutationRecoveryLock(Platform.OS, key, run),
  digest: (text: string) => digestStringAsync(CryptoDigestAlgorithm.SHA256, text),
  operationId: randomUUID,
};

async function send(actorId: string, storeId: string, command: MerchantDecision, signal: AbortSignal, admitted: () => boolean, session?: MerchantSession) {
  if (Platform.OS !== "web") {
    const origin = merchantNativeConsentOrigin;
    if (!origin) throw new WltDecisionError("NOT_SENT", 503);
    await withNativeMerchantSession(signal, bearer => {
      if (!admitted()) throw new WltDecisionError("NOT_SENT", 403);
      return recordIsolatedMerchantAgreementDecision(origin, bearer, storeId, command, signal);
    }, actorId, true);
    return;
  }
  if (usesDirectMerchantSession()) {
    if (!session?.familyId || session.actorId !== actorId || !admitted()) throw new WltDecisionError("NOT_SENT", 403);
    await directMerchantAgreement(actorId, session).decide(storeId, command, signal, admitted);
    return;
  }
  try {
    const { document } = await requestMerchantOwnerDocument({
      query: new URLSearchParams({ agreement: storeId }), actorId, method: "POST", signal,
      change: command, byteLimit: 4096, admit: admitted,
    });
    if (Object.keys(document).length !== 2 || document.actorId !== actorId || !Object.hasOwn(document, "receipt")) {
      throw new WltDecisionError("UNCONFIRMED", 503);
    }
    confirmMerchantAgreementDecision(document.receipt, storeId, command);
  } catch (error) {
    if (error instanceof DshPublicError && ["AGREEMENT_DECISION_CONFLICT", "AGREEMENT_DECISION_REJECTED"].includes(error.code)) {
      throw new WltDecisionError("REJECTED", error.status);
    }
    throw new WltDecisionError("UNCONFIRMED", 503);
  }
}

export function submitMerchantAgreementDecision(actorId: string, storeId: string, draft: DecisionDraft,
  signal: AbortSignal, admitted: () => boolean, session?: MerchantSession) {
  return submitAgreementDecision(port, actorId, storeId, draft, admitted, command => send(actorId, storeId, command, signal, admitted, session));
}
