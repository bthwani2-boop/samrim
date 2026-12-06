import * as Crypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { createNativeRecoveryStorage } from "./index.ts";

export const mutationRecoveryStorage = createNativeRecoveryStorage(SecureStore, Crypto);
