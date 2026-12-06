import { createBrowserMerchantAgreement, recordIsolatedMerchantAgreementDecision, WltDecisionError, WltReadError } from "@bthwani/wlt";
import * as Crypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import { withNativeMerchantSession } from "../access/admission-transport";
import { merchantBrowserOrigins } from "../access/browser-owner-configuration.ts";
import { type MerchantSession, requireMerchantBrowserSession } from "../access/entry-access";
import { merchantOwnerConfiguration } from "../access/owner-configuration";
import { withNativeMerchantCommand } from "../mutation-recovery/native-command-exclusion";
import { type DecisionDraft, type MerchantDecision, submitAgreementDecision } from "./commercial-agreement-recovery";

const port = {
  read: async (key: string) => Platform.OS === "web" ? window.localStorage.getItem(key) : SecureStore.getItemAsync(key, { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY }),
  write: async (key: string, value: string) => { await (Platform.OS === "web" ? window.localStorage.setItem(key, value) : SecureStore.setItemAsync(key, value, { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY })); },
  lock: async <T,>(key: string, action: () => Promise<T>): Promise<T> => {
    if (Platform.OS !== "web") return withNativeMerchantCommand(Platform.OS, key, action);
    if (!navigator.locks) throw Error("MUTATION_RECOVERY_LOCK_UNAVAILABLE");
    return navigator.locks.request(key, action);
  },
  digest: (value: string) => Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, value),
  randomUUID: Crypto.randomUUID,
};

async function send(actorId: string, storeId: string, command: MerchantDecision, signal: AbortSignal, admitted: () => boolean, session?: MerchantSession) {
  if (!admitted() || signal.aborted) throw new WltDecisionError("NOT_SENT", 403);
  if (Platform.OS === "web") {
    let owner: ReturnType<typeof createBrowserMerchantAgreement>;
    try {
      const { identity, wlt } = merchantBrowserOrigins();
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
