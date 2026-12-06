import { withNativeRecoveryLock } from "@bthwani/recovery-lock";
import * as Crypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import type { MutationRecoveryPort } from "./mutation-recovery";

const secureOptions = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };

// Customer's one device-bound command journal transport. The recovery owner
// still owns generation admission and settlement; no business effect is inferred here.
export const customerRecoveryStorage: MutationRecoveryPort = Object.freeze({
  read: (key: string) => SecureStore.getItemAsync(key, secureOptions),
  write: (key: string, value: string) => SecureStore.setItemAsync(key, value, secureOptions),
  remove: (key: string) => SecureStore.deleteItemAsync(key, secureOptions),
  lock: <T>(key: string, signal: AbortSignal, action: () => Promise<T>) =>
    withNativeRecoveryLock(Platform.OS, key, signal, action),
  digest: (value: string) => Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, value),
  randomUUID: Crypto.randomUUID,
});
