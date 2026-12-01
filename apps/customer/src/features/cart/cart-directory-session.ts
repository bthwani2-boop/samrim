import { type CustomerCartDirectory, DshPublicError, isCustomerCartStoreId, listCurrentCustomerCarts } from "@bthwani/dsh";
import { IdentityClientError, identitySessionExpiryMilliseconds, type VerifiedIdentitySession } from "@bthwani/identity";

import type { createCustomerNativeSession } from "../access/customer-native-session.ts";

type Admission = (signal: AbortSignal) => Promise<{ enabled: boolean; session: VerifiedIdentitySession | null }>;
type DirectoryResult = { value: CustomerCartDirectory; expiresAt: number };
type Verify = (signal: AbortSignal, expected?: string) => Promise<VerifiedIdentitySession>;
type Exchange = (before: VerifiedIdentitySession, after: string | undefined, signal: AbortSignal, verify: Verify) => Promise<DirectoryResult>;

const unavailable = () => new DshPublicError(503, "OWNER_UNAVAILABLE");
const denied = () => new DshPublicError(401, "UNAUTHORIZED");

function expiry(session: VerifiedIdentitySession): number {
  return identitySessionExpiryMilliseconds(session.sessionExpiresAt) ?? 0;
}

async function withinRead<T>(caller: AbortSignal, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  caller.throwIfAborted();
  const deadline = new AbortController();
  const signal = AbortSignal.any([caller, deadline.signal]);
  let interrupt!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    interrupt = () => reject(signal.reason);
    signal.addEventListener("abort", interrupt, { once: true });
  });
  const timer = setTimeout(() => deadline.abort(unavailable()), 12000);
  try {
    const result = await Promise.race([run(signal), stopped]);
    signal.throwIfAborted();
    return result;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof DshPublicError &&
      ((error.status === 401 && error.code === "UNAUTHORIZED") ||
       (error.status === 400 && error.code === "INVALID_REQUEST"))) throw error;
    throw unavailable();
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", interrupt);
  }
}

// Both platforms use one bounded admission and expiry policy; the platform
// exchange must establish a fresh owner-bound result before returning.
export function createCartDirectoryTransport(admit: Admission, exchange: Exchange) {
  const verify: Verify = async (signal, expected) => {
    signal.throwIfAborted();
    try {
      const state = await admit(signal);
      signal.throwIfAborted();
      if (!state.enabled) throw unavailable();
      if (state.session?.role !== "customer" ||
          (expected !== undefined && state.session.actorId !== expected) ||
          expiry(state.session) <= Date.now()) throw denied();
      return state.session;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof IdentityClientError &&
        ((error.status === 401 && error.code === "UNAUTHORIZED") ||
         (error.status === 403 && error.code === "FORBIDDEN"))) throw denied();
      throw error;
    }
  };

  function verifyCartDirectorySession(signal: AbortSignal, actor?: string) {
    return withinRead(signal, current => verify(current, actor));
  }

  function readVerifiedCartDirectory(caller: AbortSignal, after?: string, actor?: string): Promise<DirectoryResult> {
    return withinRead(caller, async signal => {
      if (after !== undefined && !isCustomerCartStoreId(after)) throw new DshPublicError(400, "INVALID_REQUEST");
      const before = await verify(signal, actor);
      const result = await exchange(before, after, signal, verify);
      const expiresAt = Math.min(expiry(before), result.expiresAt);
      signal.throwIfAborted();
      if (result.value.actorId !== before.actorId || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) throw denied();
      return { value: result.value, expiresAt };
    });
  }

  return { verifyCartDirectorySession, readVerifiedCartDirectory };
}

type DirectoryReceipt = { actorId: string; value: CustomerCartDirectory | null };
type NativeBinding = Readonly<{
  platform: string;
  physicalDevice: boolean;
  identity: string | undefined;
  owner: string | undefined;
  readAdmission: Admission;
  withRead: ReturnType<typeof createCustomerNativeSession>["withRead"];
}>;

export function createNativeCartDirectoryTransport(binding: NativeBinding) {
  const { platform, physicalDevice, identity, owner, readAdmission, withRead } = binding;
  function ownerOrigin(): string {
    if (platform === "android" && physicalDevice === false && identity && owner &&
        /^http:\/\/10\.0\.2\.2:[1-9][0-9]{0,4}$/.test(identity) &&
        /^http:\/\/10\.0\.2\.2:[1-9][0-9]{0,4}$/.test(owner)) {
      try {
        const i = new URL(identity), d = new URL(owner);
        if (i.origin === identity && d.origin === owner && i.port !== d.port) return owner;
      } catch { /* Reject malformed configuration. */ }
    }
    throw unavailable();
  }

  // Even a failed DSH read passes through the native session's owner
  // readback, so a commerce refusal cannot impersonate Identity sign-out.
  return createCartDirectoryTransport(readAdmission, async (before, after, signal) => {
    const origin = ownerOrigin();
    const result = await withRead<DirectoryReceipt>(signal, async bearer => {
      signal.throwIfAborted();
      try {
        const value = await listCurrentCustomerCarts(origin, bearer, before.actorId, after, signal);
        return { actorId: value.actorId, value };
      } catch {
        signal.throwIfAborted();
        return { actorId: before.actorId, value: null };
      }
    }, before.actorId);
    signal.throwIfAborted();
    if (result.kind === "signed-out") throw denied();
    if (result.kind !== "ready" || !result.value.value) throw unavailable();
    return { value: result.value.value, expiresAt: result.expiresAt };
  });
}
