import {
  readApprovedCaptainStanding, readCaptainApplication, requestCaptainApplication,
} from "@bthwani/dsh";
import {
  admitCurrentCustomerAsCaptain, establishPersistentIdentitySession,
  issueCustomerPhoneChallenge, readPersistentIdentityRole, readVerifiedIdentitySession,
  resumeCurrentCustomerCaptainSession, revokePersistentIdentitySession,
  revokeVerifiedIdentitySession, verifyCustomerPhoneChallenge,
} from "@bthwani/identity";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import { createCaptainAdmission } from "./captain-admission.ts";

// Keep the installed-device storage identifiers in the admission owner and
// retain the original isolated deployment and native keychain binding.
const options = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
export const {
  readCaptainAdmission, requestCaptainPhoneCode, verifyCaptainCode, leaveCaptainAdmission, withVerifiedCaptainOwner,
} = createCaptainAdmission({
  platform: Platform.OS,
  identityOrigin: process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_IDENTITY_ORIGIN ?? "",
  dshOrigin: process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_DSH_ORIGIN ?? "",
  identity: {
    admitCurrentCustomerAsCaptain, establishPersistentIdentitySession,
    issueCustomerPhoneChallenge, readPersistentIdentityRole, readVerifiedIdentitySession,
    resumeCurrentCustomerCaptainSession, revokePersistentIdentitySession,
    revokeVerifiedIdentitySession, verifyCustomerPhoneChallenge,
  },
  dsh: { readApprovedCaptainStanding, readCaptainApplication, requestCaptainApplication },
  secureStorage: {
    get: key => SecureStore.getItemAsync(key, options),
    put: (key, value) => SecureStore.setItemAsync(key, value, options),
    remove: key => SecureStore.deleteItemAsync(key, options),
  },
});
