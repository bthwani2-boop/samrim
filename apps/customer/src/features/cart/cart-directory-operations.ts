import { type CustomerCartDirectory, DshPublicError, isPublicId, listCurrentCustomerCarts } from "@bthwani/dsh";
import { isIdentityPermissionDenied, isIdentitySessionContextLost, type VerifiedIdentitySession } from "@bthwani/identity";
import { type NativeOwnerDependencies, readNativeCustomerAdmission } from "../access/customer-owner-session.ts";
import { type ConstrainExpiry, type OwnerOperationClock, runCustomerOwnerOperation } from "../access/owner-operation-lifetime.ts";

type CartSession = VerifiedIdentitySession & { familyId?: string };
type DirectoryAdmission = { session: CartSession; expiresAt: number };
type Admit = (signal: AbortSignal, actor: string | undefined, familyId: string | undefined, renew: boolean, now: OwnerOperationClock) => Promise<DirectoryAdmission>;
type DirectoryResult = { value: CustomerCartDirectory; expiresAt: number; familyId?: string };
type Checkpoint = () => void;
type Exchange = (before: CartSession, after: string | undefined, signal: AbortSignal, ensureCurrent: Checkpoint) => Promise<DirectoryResult>;

const directoryReadTimeoutMs = 12000;
const sessionPollTimeoutMs = 5000;
const unavailable = () => new DshPublicError(503, "OWNER_UNAVAILABLE");
const denied = () => new DshPublicError(401, "UNAUTHORIZED");

async function withinRead<T extends { expiresAt: number }>(caller: AbortSignal, timeoutMs: number, run: (signal: AbortSignal, ensureCurrent: Checkpoint, now: OwnerOperationClock, constrain: ConstrainExpiry) => Promise<T>): Promise<T> {
  caller.throwIfAborted();
  return runCustomerOwnerOperation(caller, timeoutMs, run, (error, interrupted, expired) => {
    caller.throwIfAborted();
    if (expired) throw denied();
    if (!interrupted && (isIdentitySessionContextLost(error) || isIdentityPermissionDenied(error))) throw denied();
    if (!interrupted && error instanceof DshPublicError &&
      ((error.status === 401 && error.code === "UNAUTHORIZED") ||
       (error.status === 400 && error.code === "INVALID_REQUEST"))) throw error;
    throw unavailable();
  }, receipt => receipt.expiresAt);
}

// Directory owns only its read and poll lifetime. Both platform bindings
// consume the original Customer access admission, on this operation's clock.
export function createCartDirectoryTransport(configured: () => boolean, admit: Admit, exchange: Exchange) {
  async function verifyCartDirectorySession(signal: AbortSignal, actor?: string, familyId?: string) {
    const receipt = await withinRead(signal, sessionPollTimeoutMs, async (current, check, now, constrain) => {
      check();
      const before = await admit(current, actor, familyId, false, now);
      constrain(before.expiresAt, before.session);
      check();
      return before;
    });
    return receipt.session;
  }

  function readVerifiedCartDirectory(caller: AbortSignal, after?: string, actor?: string, familyId?: string): Promise<DirectoryResult> {
    return withinRead(caller, directoryReadTimeoutMs, async (signal, check, now, constrain) => {
      if (after !== undefined && !isPublicId(after)) throw new DshPublicError(400, "INVALID_REQUEST");
      if (!configured()) throw unavailable();
      check();
      const before = await admit(signal, actor, familyId, true, now);
      constrain(before.expiresAt, before.session);
      const ensureCurrent = () => {
        check();
        if (!Number.isFinite(before.expiresAt) || before.expiresAt <= now()) throw denied();
      };
      ensureCurrent();
      const result = await exchange(before.session, after, signal, ensureCurrent);
      ensureCurrent();
      if (result.value.actorId !== before.session.actorId || !Number.isFinite(result.expiresAt)) throw unavailable();
      return { value: result.value, expiresAt: Math.min(before.expiresAt, result.expiresAt), ...(before.session.familyId ? { familyId: before.session.familyId } : {}) };
    });
  }
  return { isCartDirectoryConfigured: configured, verifyCartDirectorySession, readVerifiedCartDirectory };
}

export function createNativeCartDirectoryTransport(binding: NativeOwnerDependencies) {
  const { origin, readAdmission, withRead } = binding;
  return createCartDirectoryTransport(() => origin !== null, async (signal, actor, familyId, _reading, now) => {
    if (familyId !== undefined) throw denied();
    return readNativeCustomerAdmission(readAdmission, signal, actor, now);
  }, async (before, after, signal, ensureCurrent) => {
    if (origin === null) throw unavailable();
    const result = await withRead(signal, async bearer => {
      ensureCurrent();
      return listCurrentCustomerCarts(origin, bearer, before.actorId, after, signal);
    }, before.actorId);
    ensureCurrent();
    if (result.kind === "signed-out") throw denied();
    if (result.kind !== "ready") throw unavailable();
    return { value: result.value, expiresAt: result.expiresAt };
  });
}
