import { changeMerchantStoreProfile, createBrowserMerchantStoreProfile, DshPublicError, getMerchantStoreProfile, isPublicId, type MerchantStoreProfile, type MerchantStoreProfileChange, type MerchantStoreProfileResult, prepareMerchantStoreProfileChange } from "@bthwani/dsh";
import { isIdentityActorId } from "@bthwani/identity";
import { executeMerchantDshOperation } from "../access/admission-transport";
import type { MerchantSession } from "../access/entry-access.ts";
import { captureMerchantPublicLinkTarget, createBrowserMerchantPublicLink, type MerchantPublicLinkTarget, verifyMerchantPublicLink } from "./merchant-public-link-proof.ts";

function requireScope(storeId: string, actorId: string) {
  if (!isPublicId(storeId) || !actorId) throw new DshPublicError(400, "INVALID_STORE_PROFILE");
}

export async function readStoreProfile(
  storeId: string, actorId: string, signal: AbortSignal, session?: MerchantSession,
): Promise<MerchantStoreProfile> {
  requireScope(storeId, actorId);
  signal.throwIfAborted();
  if (!isIdentityActorId(actorId)) throw new DshPublicError(400, "INVALID_STORE_PROFILE");
  return (await executeMerchantDshOperation(actorId, signal, session, false, createBrowserMerchantStoreProfile,
    owner => owner.read(storeId, signal),
    (bearer, origin) => getMerchantStoreProfile(origin, storeId, actorId, bearer, signal))).value;
}

export async function readMerchantPublicLink(
  input: MerchantPublicLinkTarget, signal: AbortSignal, session?: MerchantSession,
): Promise<Readonly<{ value: string; expiresAt: number }>> {
  const scope = captureMerchantPublicLinkTarget(input);
  requireScope(scope.storeId, scope.actorId);
  signal.throwIfAborted();
  return executeMerchantDshOperation(scope.actorId, signal, session, false,
    createBrowserMerchantPublicLink,
    (owner, current) => owner(scope, signal, current),
    async (bearer, origin, current) => (await verifyMerchantPublicLink({ ...scope, dshOrigin: origin },
      async (storeId, actorId, lifetime) => {
        current();
        return { value: await getMerchantStoreProfile(origin, storeId, actorId, bearer, lifetime) };
      }, signal)).value);
}

export async function saveStoreProfile(
  storeId: string, actorId: string, change: MerchantStoreProfileChange, signal: AbortSignal, session?: MerchantSession,
): Promise<MerchantStoreProfileResult> {
  requireScope(storeId, actorId);
  const command = prepareMerchantStoreProfileChange(change);
  signal.throwIfAborted();
  return (await executeMerchantDshOperation(actorId, signal, session, true, createBrowserMerchantStoreProfile,
    owner => owner.save(storeId, command, signal),
    (bearer, origin) => changeMerchantStoreProfile(origin, storeId, actorId, bearer, command, signal))).value;
}
