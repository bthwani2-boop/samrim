import {
  readApprovedCaptainStanding, readCaptainApplication, requestCaptainApplication, revokeCurrentActorPushDevice,
} from "@bthwani/dsh";
import { bestEffortRevokePushDevice } from "@bthwani/expo-experience/push-registration";
import { mobileRecoveryStorage } from "@bthwani/expo-experience/recovery-storage";
import {
  admitCurrentCustomerAsCaptain, bindIsolatedIdentityStorage, establishPersistentIdentitySession,
  issueCustomerPhoneChallenge, readPersistentIdentityRole, readVerifiedIdentitySession,
  resumeCurrentCustomerCaptainSession, revokePersistentIdentitySession,
  revokeVerifiedIdentitySession, verifyCustomerPhoneChallenge,
} from "@bthwani/identity";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import { createCaptainAdmission } from "./native-admission.ts";
import { captainOwnerConfiguration } from "./owner-configuration";

const config = captainOwnerConfiguration(Platform.OS, __DEV__);
const options = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
const storage = bindIsolatedIdentityStorage(config.identityOrigin, {
  get: key => SecureStore.getItemAsync(key, options),
  put: (key, value) => SecureStore.setItemAsync(key, value, options),
  remove: key => SecureStore.deleteItemAsync(key, options),
});
export const {
  readCaptainAdmission, requestCaptainPhoneCode, verifyCaptainCode, leaveCaptainAdmission, withVerifiedCaptainOwner,
} = createCaptainAdmission({
  platform: config.platform,
  identityOrigin: config.identityOrigin ?? "",
  dshOrigin: config.dshOrigin,
  identity: {
    admitCurrentCustomerAsCaptain, establishPersistentIdentitySession,
    issueCustomerPhoneChallenge, readPersistentIdentityRole, readVerifiedIdentitySession,
    resumeCurrentCustomerCaptainSession, revokePersistentIdentitySession,
    revokeVerifiedIdentitySession, verifyCustomerPhoneChallenge,
  },
  dsh: { readApprovedCaptainStanding, readCaptainApplication, requestCaptainApplication },
  secureStorage: storage,
  async onBeforeSignOut(actorId, bearer, signal) {
    if (!config.dshOrigin) return;
    await bestEffortRevokePushDevice({
      storage: mobileRecoveryStorage,
      signal,
      revoke: (deviceId, bounded) =>
        revokeCurrentActorPushDevice(config.dshOrigin, bearer, actorId, "captain", deviceId, bounded),
    });
  },
});
