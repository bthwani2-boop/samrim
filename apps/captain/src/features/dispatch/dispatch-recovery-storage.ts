import { browserRecoveryStorage, withBrowserRecoveryLock, withNativeRecoveryLock } from "@bthwani/recovery-lock";
import * as Crypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import type { CaptainDispatchRecoveryPort } from "./dispatch-access";

const secureOptions = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };

// Platform adapter only: dispatch-access owns generation admission and DSH settlement.
export const captainDispatchRecoveryStorage: CaptainDispatchRecoveryPort = Object.freeze({
  digest: (value: string) =>
    Platform.OS === "web"
      ? browserRecoveryStorage.digest(value)
      : Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, value),
  async read(key: string): Promise<string | null> {
    return Platform.OS === "web" ? browserRecoveryStorage.read(key) : SecureStore.getItemAsync(key, secureOptions);
  },
  async write(key: string, raw: string | null): Promise<void> {
    if (Platform.OS === "web") {
      await browserRecoveryStorage.write(key, raw);
    } else if (raw === null) {
      await SecureStore.deleteItemAsync(key, secureOptions);
    } else {
      await SecureStore.setItemAsync(key, raw, secureOptions);
    }
  },
  async lock<T>(key: string, action: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (Platform.OS !== "web") return withNativeRecoveryLock(Platform.OS, key, signal, action);
    return withBrowserRecoveryLock(key, signal, action);
  },
});
