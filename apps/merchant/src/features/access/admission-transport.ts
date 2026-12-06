import { DshPublicError, MerchantStandingError, readMerchantDSHStanding } from "@bthwani/dsh";
import { type BrowserIdentitySession, bindIsolatedIdentityStorage, createBrowserIdentitySession } from "@bthwani/identity";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import { merchantBrowserOrigins } from "./browser-owner-configuration.ts";
import { type MerchantSession, merchantSessionClock, merchantSessionRemaining, requireMerchantBrowserSession } from "./entry-access";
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
  Platform.OS === "web" ? createBrowserIdentitySession(merchantBrowserOrigins().identity, "merchant").requestCode(phone, signal) : native.requestCode(phone, signal);
export const submitAdmissionCode = (ticket: string, code: string, signal: AbortSignal) =>
  Platform.OS === "web" ? createBrowserIdentitySession(merchantBrowserOrigins().identity, "merchant").verify(ticket, code, signal) : native.verify(ticket, code, signal);
export const signOutOfAdmission = (signal: AbortSignal, expectedActorId: string | null, familyId?: string) =>
  Platform.OS === "web" ? signOutBrowserAdmission(signal, expectedActorId, familyId) : native.signOut(signal, expectedActorId);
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
  if (receipt.expiresAt <= merchantSessionClock(current())()) throw new MerchantStandingError(0, "OWNER_RESPONSE_STALE");
  return receipt;
}
// One technical boundary; each feature retains its original DSH SDK,
// input, result and failure contracts. No application API or operation registry.
export async function executeMerchantDshOperation<Client, Value>(
  actorId: string, signal: AbortSignal, session: MerchantSession | undefined, writing: boolean,
  factory: (identity: string, dsh: string, session: BrowserIdentitySession) => Client,
  browser: (client: Client, current: () => void) => Promise<{ value: Value; expiresAt?: number }>,
  native: (bearer: string, origin: string, current: () => void) => Promise<Value>,
): Promise<Value> {
  function current() {
    signal.throwIfAborted();
    if (!session || session.actorId !== actorId || session.role !== "merchant" || merchantSessionRemaining(session) <= 0) {
      throw new DshPublicError(401, "UNAUTHENTICATED");
    }
    return session;
  }
  current();
  if (Platform.OS === "web") {
    const { identity, dsh } = merchantBrowserOrigins();
    const client = factory(identity, dsh, requireMerchantBrowserSession(actorId, session));
    const result = await browser(client, current);
    if (!writing) {
      const now = merchantSessionClock(current())();
      if (result.expiresAt !== undefined && (!Number.isFinite(result.expiresAt) || result.expiresAt <= now)) {
        throw new DshPublicError(0, "OWNER_RESPONSE_STALE");
      }
    }
    return result.value;
  }
  const result = await withNativeMerchantSession("dsh", signal, (bearer, origin) => {
    current();
    return native(bearer, origin, current);
  }, actorId, writing);
  if (!writing && result.expiresAt <= merchantSessionClock(current())()) throw new DshPublicError(0, "OWNER_RESPONSE_STALE");
  return result.value;
}
