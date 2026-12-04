import { CryptoDigestAlgorithm, digestStringAsync, randomUUID } from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import type { MutationRecoveryPort } from "./recovery-core";

const secure = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
const queues = new Map<string, Promise<void>>();

export const mutationRecoveryStorage: MutationRecoveryPort = {
  read: key => SecureStore.getItemAsync(key, secure),
  write: (key, value) => SecureStore.setItemAsync(key, value, secure),
  remove: key => SecureStore.deleteItemAsync(key, secure),
  lock: (key, signal, action) => {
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
