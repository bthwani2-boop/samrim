import { recordIsolatedMerchantAgreementDecision, WltDecisionError, WltReadError } from "@bthwani/wlt";
import { CryptoDigestAlgorithm, digestStringAsync, randomUUID } from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import { withNativeMerchantSession } from "../access/admission-transport";
import type { MerchantSession } from "../access/entry-access";
import { directMerchantAgreement } from "../access/merchant-owner-web";
import { merchantNativeWltOrigin } from "../access/owner-configuration";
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
  if (!admitted() || signal.aborted) throw new WltDecisionError("NOT_SENT", 403);
  if (Platform.OS === "web") {
    let owner: ReturnType<typeof directMerchantAgreement>;
    try {
      owner = directMerchantAgreement(actorId, session);
    } catch (failure) {
      if (failure instanceof WltReadError) throw new WltDecisionError("NOT_SENT", failure.status);
      throw failure;
    }
    await owner.decide(storeId, command, signal, admitted);
    return;
  }
  const origin = merchantNativeWltOrigin;
  if (!origin) throw new WltDecisionError("NOT_SENT", 503);
  await withNativeMerchantSession(signal, bearer => {
    if (!admitted()) throw new WltDecisionError("NOT_SENT", 403);
    return recordIsolatedMerchantAgreementDecision(origin, bearer, storeId, command, signal);
  }, actorId, true);
}

export function submitMerchantAgreementDecision(actorId: string, storeId: string, draft: DecisionDraft,
  signal: AbortSignal, admitted: () => boolean, session?: MerchantSession) {
  return submitAgreementDecision(port, actorId, storeId, draft, admitted, command => send(actorId, storeId, command, signal, admitted, session));
}
