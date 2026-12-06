import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import { withNativeMerchantCommand } from "../mutation-recovery/native-command-exclusion";
import type { CatalogRecoveryPort } from "./catalog-command-recovery";

const secureOptions = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };

export const catalogRecoveryStorage: CatalogRecoveryPort = {
  async read(key) {
    return Platform.OS === "web" ? window.localStorage.getItem(key) : SecureStore.getItemAsync(key, secureOptions);
  },
  async write(key, raw) {
    if (Platform.OS === "web") {
      if (raw === null) window.localStorage.removeItem(key);
      else window.localStorage.setItem(key, raw);
    } else if (raw === null) {
      await SecureStore.deleteItemAsync(key, secureOptions);
    } else {
      await SecureStore.setItemAsync(key, raw, secureOptions);
    }
  },
  lock(key, action) {
    if (Platform.OS !== "web") return withNativeMerchantCommand(Platform.OS, key, action);
    if (!navigator.locks) throw Error("MUTATION_RECOVERY_LOCK_UNAVAILABLE");
    return navigator.locks.request(key, action);
  },
};
