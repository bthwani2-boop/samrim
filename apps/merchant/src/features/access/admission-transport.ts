import { DshPublicError, MerchantStandingError, readMerchantDSHStanding, resolveDshBrowserOrigin, revokeCurrentActorPushDevice } from "@bthwani/dsh";
import { bestEffortRevokePushDevice } from "@bthwani/expo-experience/push-registration";
import { mobileRecoveryStorage } from "@bthwani/expo-experience/recovery-storage";
import { type BrowserIdentitySession, bindIsolatedIdentityStorage, createBrowserIdentitySession, identitySessionClock, identitySessionExpiryMilliseconds, resolveIdentityBrowserOrigin } from "@bthwani/identity";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import { type MerchantSession, merchantSessionRemaining, requireMerchantBrowserSession } from "./entry-access";
import {
  readBrowserAdmission, readBrowserStanding, signOutBrowserAdmission,
} from "./merchant-browser-admission.ts";
import { createMerchantNativeSession } from "./merchant-native-session";
import { merchantOwnerConfiguration } from "./owner-configuration";

const { identityOrigin } = merchantOwnerConfiguration;
const options = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
const storage = bindIsolatedIdentityStorage(identityOrigin, {
  get: key => SecureStore.getItemAsync(key, options),
  put: (key, value) => SecureStore.setItemAsync(key, value, options),
  remove: key => SecureStore.deleteItemAsync(key, options),
});
const native = createMerchantNativeSession(storage, identityOrigin);

export const readAdmission = (signal: AbortSignal) => Platform.OS === "web" ? readBrowserAdmission(signal) : native.read(signal);
export const requestAdmissionCode = (phone: string, signal: AbortSignal) =>
  Platform.OS === "web" ? createBrowserIdentitySession(resolveIdentityBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN), "merchant").requestCode(phone, signal) : native.requestCode(phone, signal);
export const submitAdmissionCode = (ticket: string, code: string, signal: AbortSignal) =>
  Platform.OS === "web" ? createBrowserIdentitySession(resolveIdentityBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN), "merchant").verify(ticket, code, signal) : native.verify(ticket, code, signal);
export async function signOutOfAdmission(signal: AbortSignal, expectedActorId: string | null, familyId?: string): Promise<void> {
  if (Platform.OS === "web") return signOutBrowserAdmission(signal, expectedActorId, familyId);
  if (expectedActorId && merchantOwnerConfiguration.dshOrigin) {
    await bestEffortRevokePushDevice({
      storage: mobileRecoveryStorage,
      signal,
      revoke: (deviceId, bounded) =>
        native.withSession("dsh", bounded, merchantOwnerConfiguration.dshOrigin, (bearer, origin) =>
          revokeCurrentActorPushDevice(origin, bearer, expectedActorId, "merchant", deviceId, bounded), expectedActorId, true),
    });
  }
  return native.signOut(signal, expectedActorId);
}
export async function withNativeMerchantSession<T>(
  owner: "dsh" | "wlt", signal: AbortSignal, run: (bearer: string, origin: string) => Promise<T>, actorId: string, isWrite = false,
): Promise<Readonly<{ value: T; expiresAt: number }>> {
  if (Platform.OS === "web") throw new MerchantStandingError(503, "OWNER_UNAVAILABLE");
  const origin = owner === "dsh" ? merchantOwnerConfiguration.dshOrigin : merchantOwnerConfiguration.wltOrigin;
  return native.withSession(owner, signal, origin, run, actorId, isWrite);
}
export async function readMerchantStanding(signal: AbortSignal, actorId: string, session?: MerchantSession) {
  if (Platform.OS === "web") return readBrowserStanding(actorId, signal, session);
  function current() {
    signal.throwIfAborted();
    if (!session || session.actorId !== actorId || session.role !== "merchant" || merchantSessionRemaining(session) <= 0) {
      throw new MerchantStandingError(0, "OWNER_RESPONSE_STALE");
    }
    return session;
  }
  current();
  const receipt = await withNativeMerchantSession("dsh", signal, async (bearer, origin) => {
    current();
    const standing = await readMerchantDSHStanding(origin, bearer, signal);
    if (standing.actorId !== actorId) throw new MerchantStandingError(502, "OWNER_RESPONSE_INVALID");
    return standing;
  }, actorId);
  if (receipt.expiresAt <= identitySessionClock(current())()) throw new MerchantStandingError(0, "OWNER_RESPONSE_STALE");
  return receipt;
}
// One technical boundary; each feature retains its original DSH SDK,
// input, result and failure contracts. No application API or operation registry.
export async function executeMerchantDshOperation<Client, Value>(
  actorId: string, signal: AbortSignal, session: MerchantSession | undefined, writing: boolean,
  factory: (identity: string, dsh: string, session: BrowserIdentitySession) => Client,
  browser: (client: Client, current: (expiresAt?: number) => void) => Promise<{ value: Value; expiresAt: number }>,
  native: (bearer: string, origin: string, current: () => void) => Promise<Value>,
): Promise<Readonly<{ value: Value; expiresAt: number }>> {
  function current(expiresAt?: number) {
    signal.throwIfAborted();
    if (!session || session.actorId !== actorId || session.role !== "merchant" || merchantSessionRemaining(session) <= 0) {
      throw new DshPublicError(401, "UNAUTHENTICATED");
    }
    if (expiresAt !== undefined && (!Number.isSafeInteger(expiresAt) || expiresAt <= identitySessionClock(session)())) {
      throw new DshPublicError(0, "OWNER_RESPONSE_STALE");
    }
    return session;
  }
  const original = current();
  let result: Readonly<{ value: Value; expiresAt: number }>;
  if (Platform.OS === "web") {
    const identity = resolveIdentityBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN);
    const dsh = resolveDshBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN);
    result = await browser(factory(identity, dsh, requireMerchantBrowserSession(actorId, original)), current);
  } else {
    result = await withNativeMerchantSession("dsh", signal, (bearer, origin) => {
      current();
      return native(bearer, origin, current);
    }, actorId, writing);
  }
  // A settled command is evidence of an owner effect, not a new permission
  // to act. Do not turn an acknowledged effect into a false rejection.
  const expiresAt = Math.min(identitySessionExpiryMilliseconds(original.sessionExpiresAt) ?? 0, result.expiresAt);
  if (!writing) current(expiresAt);
  return Object.freeze({ value: result.value, expiresAt });
}
