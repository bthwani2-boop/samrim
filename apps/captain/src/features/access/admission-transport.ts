import {
  readApprovedCaptainStanding, readCaptainApplication, requestCaptainApplication,
} from "@bthwani/dsh";
import {
  admitCurrentCustomerAsCaptain, bindIsolatedIdentityStorage, establishPersistentIdentitySession,
  issueCustomerPhoneChallenge, readPersistentIdentityRole, readVerifiedIdentitySession,
  resumeCurrentCustomerCaptainSession, revokePersistentIdentitySession,
  revokeVerifiedIdentitySession, verifyCustomerPhoneChallenge,
} from "@bthwani/identity";
import * as SecureStore from "expo-secure-store";
import { createCaptainAdmission } from "./captain-admission.ts";
import { captainOwnerConfiguration } from "./owner-configuration";

const options = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
const storage = bindIsolatedIdentityStorage(captainOwnerConfiguration.identityOrigin, {
  get: key => SecureStore.getItemAsync(key, options),
  put: (key, value) => SecureStore.setItemAsync(key, value, options),
  remove: key => SecureStore.deleteItemAsync(key, options),
});
export const {
  readCaptainAdmission, requestCaptainPhoneCode, verifyCaptainCode, leaveCaptainAdmission, withVerifiedCaptainOwner,
} = createCaptainAdmission({
  platform: captainOwnerConfiguration.platform,
  identityOrigin: captainOwnerConfiguration.identityOrigin ?? "",
  dshOrigin: captainOwnerConfiguration.dshOrigin,
  identity: {
    admitCurrentCustomerAsCaptain, establishPersistentIdentitySession,
    issueCustomerPhoneChallenge, readPersistentIdentityRole, readVerifiedIdentitySession,
    resumeCurrentCustomerCaptainSession, revokePersistentIdentitySession,
    revokeVerifiedIdentitySession, verifyCustomerPhoneChallenge,
  },
  dsh: { readApprovedCaptainStanding, readCaptainApplication, requestCaptainApplication },
  secureStorage: storage,
});
