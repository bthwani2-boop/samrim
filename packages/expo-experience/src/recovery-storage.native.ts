import { type RecoveryStorage, withNativeRecoveryLock } from "@bthwani/recovery-lock";
import * as Crypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";

const secureOptions = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };

async function write(key: string, raw: string | null): Promise<void> {
  if (raw === null) await SecureStore.deleteItemAsync(key, secureOptions);
  else await SecureStore.setItemAsync(key, raw, secureOptions);
}

// Expo binds its native storage and crypto once; recovery-lock owns exclusion.
// The application owns the existing key namespace and durable journal semantics.
export const mobileRecoveryStorage: RecoveryStorage = Object.freeze({
  read: (key: string) => SecureStore.getItemAsync(key, secureOptions),
  write,
  remove: (key: string) => write(key, null),
  lock: <T>(key: string, action: () => Promise<T>, signal?: AbortSignal) =>
    withNativeRecoveryLock(Platform.OS, key, signal, action),
  digest: (value: string) => Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, value),
  randomUUID: Crypto.randomUUID,
});
