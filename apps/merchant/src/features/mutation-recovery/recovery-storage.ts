import { CryptoDigestAlgorithm, digestStringAsync, randomUUID } from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import { withMutationRecoveryLock } from "./recovery-lock";

export type MutationRecoveryStorage = Readonly<{
  read: (key: string) => Promise<string | null>;
  write: (key: string, value: string) => Promise<void>;
  remove: (key: string) => Promise<void>;
  lock: <T>(key: string, action: () => Promise<T>) => Promise<T>;
  digest: (value: string) => Promise<string>;
  randomUUID: () => string;
}>;

// Only operation recovery metadata belongs here; Identity credentials and
// owner command semantics retain their original independent boundaries.
const secure = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
export const mutationRecoveryStorage: MutationRecoveryStorage = {
  read: key => SecureStore.getItemAsync(key, secure),
  write: (key, value) => SecureStore.setItemAsync(key, value, secure),
  remove: key => SecureStore.deleteItemAsync(key, secure),
  lock: (key, action) => withMutationRecoveryLock(Platform.OS, key, action),
  digest: value => digestStringAsync(CryptoDigestAlgorithm.SHA256, value),
  randomUUID,
};
