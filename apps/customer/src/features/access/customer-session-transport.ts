import { bindIsolatedIdentityStorage, isolatedIdentityStorageOrigin } from "@bthwani/identity";
import * as SecureStore from "expo-secure-store";
import { createCustomerNativeSession } from "./customer-native-session";
import { customerOwnerConfiguration } from "./owner-configuration";

const identityOrigin = isolatedIdentityStorageOrigin(customerOwnerConfiguration.identityOrigin);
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
export const signOutCustomer: (signal: AbortSignal, expectedActorId: string, expectedFamilyId?: string) => Promise<void> = native.signOut;
export const withVerifiedNativeCustomerRead = native.withRead;
