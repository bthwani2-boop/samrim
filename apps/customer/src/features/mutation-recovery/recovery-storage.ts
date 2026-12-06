import { createNativeRecoveryStorage } from "@bthwani/mutation-recovery";
import * as Crypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";

export const mutationRecoveryStorage = createNativeRecoveryStorage(SecureStore, Crypto);
