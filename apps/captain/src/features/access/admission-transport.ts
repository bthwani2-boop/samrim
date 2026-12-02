import {
  readApprovedCaptainStanding, readCaptainApplication, requestCaptainApplication,
} from "@bthwani/dsh";
import {
  admitCurrentCustomerAsCaptain, bindIsolatedIdentityStorage, establishPersistentIdentitySession,
  isolatedIdentityStorageOrigin, issueCustomerPhoneChallenge, readPersistentIdentityRole, readVerifiedIdentitySession,
  resumeCurrentCustomerCaptainSession, revokePersistentIdentitySession,
  revokeVerifiedIdentitySession, verifyCustomerPhoneChallenge,
} from "@bthwani/identity";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import { createCaptainAdmission } from "./captain-admission.ts";

const identityOrigin = isolatedIdentityStorageOrigin(process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_IDENTITY_ORIGIN);
const options = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
const storage = bindIsolatedIdentityStorage(identityOrigin, {
  get: key => SecureStore.getItemAsync(key, options),
  put: (key, value) => SecureStore.setItemAsync(key, value, options),
  remove: key => SecureStore.deleteItemAsync(key, options),
});
export const {
  readCaptainAdmission, requestCaptainPhoneCode, verifyCaptainCode, leaveCaptainAdmission, withVerifiedCaptainOwner,
} = createCaptainAdmission({
  platform: Platform.OS,
  identityOrigin: identityOrigin ?? "",
  dshOrigin: process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_DSH_ORIGIN ?? "",
  identity: {
    admitCurrentCustomerAsCaptain, establishPersistentIdentitySession,
    issueCustomerPhoneChallenge, readPersistentIdentityRole, readVerifiedIdentitySession,
    resumeCurrentCustomerCaptainSession, revokePersistentIdentitySession,
    revokeVerifiedIdentitySession, verifyCustomerPhoneChallenge,
  },
  dsh: { readApprovedCaptainStanding, readCaptainApplication, requestCaptainApplication },
  secureStorage: storage,
});
