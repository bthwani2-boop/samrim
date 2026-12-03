import { MerchantStandingError, readMerchantDSHStanding } from "@bthwani/dsh";
import { bindIsolatedIdentityStorage, isolatedIdentityStorageOrigin } from "@bthwani/identity";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import { createMerchantNativeSession } from "./merchant-native-session";
import {
  readBrowserAdmission, readBrowserStanding, requestBrowserAdmissionCode,
  signOutBrowserAdmission, submitBrowserAdmissionCode,
} from "./merchant-owner-web.ts";

const identityOrigin = isolatedIdentityStorageOrigin(process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_IDENTITY_ORIGIN, "http");
const options = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
const storage = bindIsolatedIdentityStorage(identityOrigin, {
  get: key => SecureStore.getItemAsync(key, options),
  put: (key, value) => SecureStore.setItemAsync(key, value, options),
  remove: key => SecureStore.deleteItemAsync(key, options),
});
const native = createMerchantNativeSession(storage, identityOrigin ?? undefined,
  process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_DSH_ORIGIN);

export const readAdmission = (signal: AbortSignal) => Platform.OS === "web" ? readBrowserAdmission(signal) : native.read(signal);
export const requestAdmissionCode = (phone: string, signal: AbortSignal) =>
  Platform.OS === "web" ? requestBrowserAdmissionCode(phone, signal) : native.requestCode(phone, signal);
export const submitAdmissionCode = (ticket: string, code: string, signal: AbortSignal) =>
  Platform.OS === "web" ? submitBrowserAdmissionCode(ticket, code, signal) : native.verify(ticket, code, signal);
export const signOutOfAdmission = (signal: AbortSignal, expectedActorId: string | null) =>
  Platform.OS === "web" ? signOutBrowserAdmission(signal, expectedActorId) : native.signOut(signal, expectedActorId);
export async function withNativeMerchantSession<T>(
  signal: AbortSignal, run: (bearer: string, origin: string) => Promise<T>, actorId: string, isWrite = false,
): Promise<T> {
  if (Platform.OS === "web") throw new MerchantStandingError(503, "OWNER_UNAVAILABLE");
  return native.withSession(signal, run, actorId, isWrite);
}
export async function readMerchantStanding(signal: AbortSignal, actorId: string) {
  if (Platform.OS === "web") return readBrowserStanding(actorId, signal);
  return withNativeMerchantSession(signal, async (bearer, origin) => {
    const standing = await readMerchantDSHStanding(origin, bearer, signal);
    if (standing.actorId !== actorId) throw new MerchantStandingError(502, "OWNER_RESPONSE_INVALID");
    return standing;
  }, actorId);
}
