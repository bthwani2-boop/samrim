import { type CustomerCartDirectory, DshPublicError, isPublicId, listCurrentCustomerCarts } from "@bthwani/dsh";
import { IdentityClientError, identitySessionExpiryMilliseconds, type VerifiedIdentitySession } from "@bthwani/identity";

import type { createCustomerNativeSession } from "../access/customer-native-session.ts";

type Admission = (signal: AbortSignal) => Promise<{ enabled: boolean; session: VerifiedIdentitySession | null }>;
type DirectoryResult = { value: CustomerCartDirectory; expiresAt: number };
type VerifiedAdmission = { session: VerifiedIdentitySession; expiresAt: number };
type Checkpoint = () => void;
type Verify = (expected?: string) => Promise<VerifiedAdmission>;
type Exchange = (before: VerifiedIdentitySession, after: string | undefined, signal: AbortSignal, verify: Verify, ensureCurrent: Checkpoint) => Promise<DirectoryResult>;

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
  async function verify(signal: AbortSignal, ensureCurrent: Checkpoint, expected?: string): Promise<VerifiedAdmission> {
    ensureCurrent();
    try {
      const state = await admit(signal);
      ensureCurrent();
      if (!state.enabled) throw unavailable();
      if (state.session?.role !== "customer" ||
          (expected !== undefined && state.session.actorId !== expected)) throw denied();
      const expiresAt = identitySessionExpiryMilliseconds(state.session.sessionExpiresAt);
      if (expiresAt === null || expiresAt <= Date.now()) throw denied();
      return { session: state.session, expiresAt };
    } catch (error) {
      ensureCurrent();
      if (error instanceof IdentityClientError &&
        ((error.status === 401 && error.code === "UNAUTHORIZED") ||
         (error.status === 403 && error.code === "FORBIDDEN"))) throw denied();
      throw error;
    }
  }

  function verifyCartDirectorySession(signal: AbortSignal, actor?: string) {
    return withinRead(signal, sessionPollTimeoutMs, async (current, ensureCurrent) => (await verify(current, ensureCurrent, actor)).session);
  }

  function readVerifiedCartDirectory(caller: AbortSignal, after?: string, actor?: string): Promise<DirectoryResult> {
    return withinRead(caller, directoryReadTimeoutMs, async (signal, ensureCurrent) => {
      if (after !== undefined && !isPublicId(after)) throw new DshPublicError(400, "INVALID_REQUEST");
      const verifyCurrent: Verify = expected => verify(signal, ensureCurrent, expected);
      const before = await verifyCurrent(actor);
      ensureCurrent();
      const result = await exchange(before.session, after, signal, verifyCurrent, ensureCurrent);
      ensureCurrent();
      const expiresAt = Math.min(before.expiresAt, result.expiresAt);
      if (result.value.actorId !== before.session.actorId || !Number.isFinite(result.expiresAt)) throw unavailable();
      if (expiresAt <= Date.now()) throw denied();
      return { value: result.value, expiresAt };
    });
  }

  return { verifyCartDirectorySession, readVerifiedCartDirectory };
}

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
  function ownerOrigin(): string | null {
    if (platform === "android" && physicalDevice === false && identity && owner &&
        /^http:\/\/10\.0\.2\.2:[1-9][0-9]{0,4}$/.test(identity) &&
        /^http:\/\/10\.0\.2\.2:[1-9][0-9]{0,4}$/.test(owner)) {
      try {
        const i = new URL(identity), d = new URL(owner);
        if (i.origin === identity && d.origin === owner && i.port !== d.port) return owner;
      } catch { /* Reject malformed configuration. */ }
    }
    return null;
  }
  const origin = ownerOrigin();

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
