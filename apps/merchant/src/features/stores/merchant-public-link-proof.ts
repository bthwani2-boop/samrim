import { browserDshOriginAdmitted, createBrowserMerchantStoreProfile, DshPublicError, getPublicOffer, getPublicStore, isPublicId, type MerchantStoreProfile, publicStorefrontOfferUrl, publicStorefrontUrl } from "@bthwani/dsh";
import { createBrowserIdentitySession, isIdentityActorId } from "@bthwani/identity";
import { merchantBrowserOrigins } from "../access/browser-owner-configuration.ts";
import { type MerchantSession, requireMerchantBrowserSession } from "../access/entry-access.ts";

export type MerchantPublicLinkTarget = Readonly<{
  actorId: string;
  storeId: string;
  customerOrigin: string | undefined;
  offer?: Readonly<{ id: string; variantId: string }> | undefined;
}>;

type LinkScope = MerchantPublicLinkTarget & Readonly<{ dshOrigin: string }>;

type ReadProfile = (storeId: string, actorId: string, signal: AbortSignal) => Promise<MerchantStoreProfile>;

export function merchantPublicUrl(scope: Pick<MerchantPublicLinkTarget, "storeId" | "customerOrigin" | "offer">): string | null {
  return scope.offer
    ? publicStorefrontOfferUrl(scope.storeId, scope.offer.id, scope.customerOrigin)
    : publicStorefrontUrl(scope.storeId, scope.customerOrigin);
}

// Public visibility and current Merchant scope are separate facts. The
// authenticated profile read is last, so the action never relies solely on a
// previously rendered Store or an anonymous public response.
export async function verifyMerchantPublicLink(scope: LinkScope, readProfile: ReadProfile, signal: AbortSignal): Promise<string> {
  const link = merchantPublicUrl(scope);
  if (!link || !scope.actorId) throw new Error("Invalid Merchant public link scope");
  signal.throwIfAborted();
  if (scope.offer) {
    const offer = await getPublicOffer(scope.dshOrigin, scope.storeId, scope.offer.id, signal);
    if (offer.variantId !== scope.offer.variantId) throw new Error("Unexpected public variant");
  } else {
    await getPublicStore(scope.dshOrigin, scope.storeId, signal);
  }
  signal.throwIfAborted();
  const profile = await readProfile(scope.storeId, scope.actorId, signal);
  signal.throwIfAborted();
  if (profile.actorId !== scope.actorId || profile.storeId !== scope.storeId || !profile.published) {
    throw new Error("Merchant Store publication not verified");
  }
  return link;
}

export async function readBrowserMerchantPublicLink(scope: MerchantPublicLinkTarget, signal: AbortSignal, session?: MerchantSession) {
  if (!isPublicId(scope.storeId) || !isIdentityActorId(scope.actorId)) throw new DshPublicError(400, "INVALID_STORE_PROFILE");
  const admitted = requireMerchantBrowserSession(scope.actorId, session);
  const { identity, dsh } = merchantBrowserOrigins();
  if (!browserDshOriginAdmitted(dsh) || !createBrowserIdentitySession(identity, "merchant").configured()) {
    throw new DshPublicError(503, "OWNER_UNAVAILABLE");
  }
  // Public and authenticated evidence must refer to the same browser owner.
  const owner = createBrowserMerchantStoreProfile(identity, dsh, admitted);
  return verifyMerchantPublicLink({ ...scope, dshOrigin: dsh }, async (storeId, _actorId, lifetime) => (await owner.read(storeId, lifetime)).value, signal);
}
