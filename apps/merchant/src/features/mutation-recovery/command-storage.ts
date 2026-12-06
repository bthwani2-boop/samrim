import * as Crypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import { withNativeMerchantCommand } from "./native-command-exclusion";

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
    if (Platform.OS !== "web") return withNativeMerchantCommand(Platform.OS, key, action);
    if (!navigator.locks) throw Error("MUTATION_RECOVERY_LOCK_UNAVAILABLE");
    return navigator.locks.request(key, action);
  },
});
