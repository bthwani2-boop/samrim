import { CryptoDigestAlgorithm, digestStringAsync, randomUUID } from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import type { CheckoutRecoveryPort } from "./checkout-intent-recovery";

const secure = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
const queues = new Map<string, Promise<void>>();

export const checkoutRecoveryStorage: CheckoutRecoveryPort = {
  read: async key => Platform.OS === "web" ? window.localStorage.getItem(key) : SecureStore.getItemAsync(key, secure),
  write: async (key, value) => {
    if (Platform.OS === "web") window.localStorage.setItem(key, value);
    else await SecureStore.setItemAsync(key, value, secure);
  },
  lock: (key, signal, action) => {
    if (Platform.OS === "web") {
      if (!window.navigator.locks) return Promise.reject(Error("CHECKOUT_RECOVERY_LOCK_UNAVAILABLE"));
      return window.navigator.locks.request(key, { signal }, action);
    }
    const result = (queues.get(key) ?? Promise.resolve()).then(() => {
      signal.throwIfAborted();
      return action();
    });
    const tail = result.then(() => undefined, () => undefined);
    queues.set(key, tail);
    void tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
    return result;
  },
  digest: value => digestStringAsync(CryptoDigestAlgorithm.SHA256, value),
  randomUUID,
};
