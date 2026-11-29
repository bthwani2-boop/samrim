import * as SecureStore from "expo-secure-store";
import { createCustomerNativeSession, isolatedCustomerNativeOrigin } from "./customer-native-session";

const options = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
const native = createCustomerNativeSession({
  get: key => SecureStore.getItemAsync(key, options),
  put: (key, value) => SecureStore.setItemAsync(key, value, options),
  remove: key => SecureStore.deleteItemAsync(key, options),
}, isolatedCustomerNativeOrigin(process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_IDENTITY_ORIGIN));

export const readCustomerAdmission = native.read;
export const requestCustomerCode = native.requestCode;
export const verifyCustomerCode = native.verify;
export const signOutCustomer = native.signOut;
export const withVerifiedNativeCustomerRead = native.withRead;
