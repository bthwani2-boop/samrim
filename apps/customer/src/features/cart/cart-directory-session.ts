import { type CustomerCartDirectory, DshPublicError, isolatedNativeDshOrigin, isPublicId, listCurrentCustomerCarts } from "@bthwani/dsh";
import { IdentityClientError, identitySessionExpiryMilliseconds, type VerifiedIdentitySession } from "@bthwani/identity";

import type { createCustomerNativeSession } from "../access/customer-native-session.ts";

type CartSession = VerifiedIdentitySession & { familyId?: string };
type Admission = (signal: AbortSignal, expected?: string, familyId?: string, renew?: boolean) => Promise<{ enabled: boolean; session: CartSession | null }>;
type DirectoryResult = { value: CustomerCartDirectory; expiresAt: number; familyId?: string };
type VerifiedAdmission = { session: CartSession; expiresAt: number };
type Checkpoint = () => void;
type Verify = (expected?: string, familyId?: string) => Promise<VerifiedAdmission>;
type Exchange = (before: CartSession, after: string | undefined, signal: AbortSignal, verify: Verify, ensureCurrent: Checkpoint) => Promise<DirectoryResult>;

const directoryReadTimeoutMs = 12000;
const sessionPollTimeoutMs = 5000;

const unavailable = () => new DshPublicError(503, "OWNER_UNAVAILABLE");
const denied = () => new DshPublicError(401, "UNAUTHORIZED");

async function withinRead<T>(caller: AbortSignal, timeoutMs: number, run: (signal: AbortSignal, ensureCurrent: Checkpoint) => Promise<T>): Promise<T> {
  caller.throwIfAborted();
  const deadline = new AbortController();
  const signal = AbortSignal.any([caller, deadline.signal]);
  const cutoff = performance.now() + timeoutMs;
  const ensureCurrent = () => {
    if (!signal.aborted && performance.now() >= cutoff) deadline.abort(unavailable());
    signal.throwIfAborted();
  };
  let interrupt!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    interrupt = () => reject(signal.reason);
    signal.addEventListener("abort", interrupt, { once: true });
  });
  const timer = setTimeout(() => deadline.abort(unavailable()), timeoutMs);
  try {
    const result = await Promise.race([run(signal, ensureCurrent), stopped]);
    ensureCurrent();
    return result;
  } catch (error) {
    ensureCurrent();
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
  async function verify(signal: AbortSignal, ensureCurrent: Checkpoint, expected?: string, familyId?: string, renew = false): Promise<VerifiedAdmission> {
    ensureCurrent();
    try {
      const state = await admit(signal, expected, familyId, renew);
      ensureCurrent();
      if (!state.enabled) throw unavailable();
      if (state.session?.role !== "customer" ||
          (expected !== undefined && state.session.actorId !== expected) ||
          ((expected !== undefined || familyId !== undefined) && state.session.familyId !== familyId)) throw denied();
      const expiresAt = identitySessionExpiryMilliseconds(state.session.sessionExpiresAt);
      if (expiresAt === null || expiresAt <= Date.now()) throw denied();
      return { session: state.session, expiresAt };
    } catch (error) {
      ensureCurrent();
      if (error instanceof IdentityClientError &&
        ((error.status === 401 && error.code === "UNAUTHORIZED") ||
         (error.status === 403 && error.code === "FORBIDDEN") ||
         (error.status === 409 && error.code === "SESSION_CONTEXT_CHANGED"))) throw denied();
      throw error;
    }
  }

  function verifyCartDirectorySession(signal: AbortSignal, actor?: string, familyId?: string) {
    return withinRead(signal, sessionPollTimeoutMs, async (current, ensureCurrent) => (await verify(current, ensureCurrent, actor, familyId)).session);
  }

  function readVerifiedCartDirectory(caller: AbortSignal, after?: string, actor?: string, familyId?: string): Promise<DirectoryResult> {
    return withinRead(caller, directoryReadTimeoutMs, async (signal, ensureCurrent) => {
      if (after !== undefined && !isPublicId(after)) throw new DshPublicError(400, "INVALID_REQUEST");
      const verifyCurrent: Verify = (expected, family) => verify(signal, ensureCurrent, expected, family);
      const before = await verify(signal, ensureCurrent, actor, familyId, true);
      ensureCurrent();
      const result = await exchange(before.session, after, signal, verifyCurrent, ensureCurrent);
      ensureCurrent();
      const expiresAt = Math.min(before.expiresAt, result.expiresAt);
      if (result.value.actorId !== before.session.actorId || !Number.isFinite(result.expiresAt)) throw unavailable();
      if (expiresAt <= Date.now()) throw denied();
      return { value: result.value, expiresAt, ...(before.session.familyId ? { familyId: before.session.familyId } : {}) };
    });
  }

  return { verifyCartDirectorySession, readVerifiedCartDirectory };
}

type NativeBinding = Readonly<{
  platform: string;
  physicalDevice: boolean;
  development: boolean;
  identity: string | undefined;
  owner: string | undefined;
  readAdmission: Admission;
  withRead: ReturnType<typeof createCustomerNativeSession>["withRead"];
}>;

export function createNativeCartDirectoryTransport(binding: NativeBinding) {
  const { platform, physicalDevice, identity, owner, development, readAdmission, withRead } = binding;
  const origin = isolatedNativeDshOrigin(platform, physicalDevice, identity, owner, development);

  // Even a failed DSH read passes through the native session's owner
  // readback, so a commerce refusal cannot impersonate Identity sign-out.
  const transport = createCartDirectoryTransport(readAdmission, async (before, after, signal, _verify, ensureCurrent) => {
    if (origin === null) throw unavailable();
    const result = await withRead(signal, async bearer => {
      ensureCurrent();
      try {
        const value = await listCurrentCustomerCarts(origin, bearer, before.actorId, after, signal);
        ensureCurrent();
        return value;
      } catch {
        ensureCurrent();
        throw unavailable();
      }
    }, before.actorId);
    ensureCurrent();
    if (result.kind === "signed-out") throw denied();
    if (result.kind !== "ready") throw unavailable();
    return { value: result.value, expiresAt: result.expiresAt };
  });
  return { ...transport, cartDirectoryConfigured: origin !== null };
}
