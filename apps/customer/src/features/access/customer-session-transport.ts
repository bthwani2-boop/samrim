import { revokeCurrentActorPushDevice } from "@bthwani/dsh";
import { bestEffortRevokePushDevice } from "@bthwani/expo-experience/push-registration";
import { mobileRecoveryStorage } from "@bthwani/expo-experience/recovery-storage";
import { bindIsolatedIdentityStorage } from "@bthwani/identity";
import * as SecureStore from "expo-secure-store";
import { createCustomerNativeSession } from "./customer-native-session";
import { customerOwnerConfiguration } from "./owner-configuration";

const identityOrigin = customerOwnerConfiguration.nativeIdentityOrigin;
const dshOrigin = customerOwnerConfiguration.nativeDshOrigin;
const options = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
const storage = bindIsolatedIdentityStorage(identityOrigin, {
  get: key => SecureStore.getItemAsync(key, options),
  put: (key, value) => SecureStore.setItemAsync(key, value, options),
  remove: key => SecureStore.deleteItemAsync(key, options),
});
const native = createCustomerNativeSession(storage, identityOrigin);

export const readCustomerAdmission = native.read;
export const requestCustomerCode = native.requestCode;
export const verifyCustomerCode = native.verify;
export async function signOutCustomer(signal: AbortSignal, expectedActorId: string, _expectedFamilyId?: string): Promise<void> {
  if (dshOrigin) {
    await bestEffortRevokePushDevice({
      storage: mobileRecoveryStorage,
      signal,
      revoke: (deviceId, bounded) =>
        native.withRead(bounded, (bearer, actorId) =>
          revokeCurrentActorPushDevice(dshOrigin, bearer, actorId, "customer", deviceId, bounded), expectedActorId),
    });
  }
  return native.signOut(signal, expectedActorId);
}
export const withVerifiedNativeCustomerRead = native.withRead;
