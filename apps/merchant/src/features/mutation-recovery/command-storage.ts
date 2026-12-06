import { withBrowserRecoveryLock, withNativeRecoveryLock } from "@bthwani/recovery-lock";
import * as Crypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";

const secureOptions = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };

// Platform adapter only: domain owners retain command admission and settlement.
export const merchantCommandStorage = Object.freeze({
  digest: (value: string) => Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, value),
  randomUUID: Crypto.randomUUID,
  async read(key: string): Promise<string | null> {
    return Platform.OS === "web" ? window.localStorage.getItem(key) : SecureStore.getItemAsync(key, secureOptions);
  },
  async write(key: string, raw: string | null): Promise<void> {
    if (Platform.OS === "web") {
      if (raw === null) window.localStorage.removeItem(key);
      else window.localStorage.setItem(key, raw);
    } else if (raw === null) {
      await SecureStore.deleteItemAsync(key, secureOptions);
    } else {
      await SecureStore.setItemAsync(key, raw, secureOptions);
    }
  },
  async lock<T>(key: string, action: () => Promise<T>): Promise<T> {
    if (Platform.OS !== "web") return withNativeRecoveryLock(Platform.OS, key, undefined, action);
    return withBrowserRecoveryLock(key, undefined, action);
  },
});
