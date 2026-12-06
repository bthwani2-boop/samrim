import { browserDshOriginAdmitted, createBrowserMerchantStoreProfile, DshPublicError, getPublicOffer, getPublicStore, isPublicId, type MerchantStoreProfile, publicStorefrontOfferUrl, publicStorefrontUrl } from "@bthwani/dsh";
import { type BrowserIdentitySession, createBrowserIdentitySession, isIdentityActorId } from "@bthwani/identity";

export type MerchantPublicLinkTarget = Readonly<{
  actorId: string;
  storeId: string;
  customerOrigin: string | undefined;
  offer?: Readonly<{ id: string; variantId: string }> | undefined;
}>;

type LinkScope = MerchantPublicLinkTarget & Readonly<{ dshOrigin: string }>;
type ReadProfile = (storeId: string, actorId: string, signal: AbortSignal) => Promise<MerchantStoreProfile>;

// Capture one target before any owner observation or deferred session
// admission. The public lookup, private lookup and link must share it.
export function captureMerchantPublicLinkTarget(input: MerchantPublicLinkTarget): MerchantPublicLinkTarget {
  const { actorId, storeId, customerOrigin, offer } = input;
  return Object.freeze({ actorId, storeId, customerOrigin,
    ...(offer === undefined ? {} : { offer: Object.freeze({ id: offer.id, variantId: offer.variantId }) }),
  });
}

export function merchantPublicUrl(scope: Pick<MerchantPublicLinkTarget, "storeId" | "customerOrigin" | "offer">): string | null {
  return scope.offer
    ? isPublicId(scope.offer.variantId) ? publicStorefrontOfferUrl(scope.storeId, scope.offer.id, scope.customerOrigin) : null
    : publicStorefrontUrl(scope.storeId, scope.customerOrigin);
}

function requireTarget(scope: MerchantPublicLinkTarget): string {
  const link = merchantPublicUrl(scope);
  if (!link || !isIdentityActorId(scope.actorId)) throw new DshPublicError(400, "INVALID_STORE_PROFILE");
  return link;
}

// Public visibility and current Merchant scope are separate facts. Both
// observations must prove the exact original target. Private authorization
// remains the DSH owner's decision, not a local publication decision.
export async function verifyMerchantPublicLink(input: LinkScope, readProfile: ReadProfile, signal: AbortSignal): Promise<string> {
  const scope = captureMerchantPublicLinkTarget(input);
  const origin = input.dshOrigin;
  const link = requireTarget(scope);
  signal.throwIfAborted();
  if (scope.offer) {
    const offer = await getPublicOffer(origin, scope.storeId, scope.offer.id, signal);
    if (offer.variantId !== scope.offer.variantId) throw new Error("Unexpected public variant");
  } else {
    await getPublicStore(origin, scope.storeId, signal);
  }
  signal.throwIfAborted();
  const profile = await readProfile(scope.storeId, scope.actorId, signal);
  signal.throwIfAborted();
  if (profile.actorId !== scope.actorId || profile.storeId !== scope.storeId || !profile.published) {
    throw new Error("Merchant Store publication not verified");
  }
  return link;
}

export function createBrowserMerchantPublicLink(identity: string, dsh: string, admitted: BrowserIdentitySession) {
  return async (input: MerchantPublicLinkTarget, signal: AbortSignal, current: () => void) => {
    const scope = captureMerchantPublicLinkTarget(input);
    requireTarget(scope);
    if (admitted.actorId !== scope.actorId || admitted.role !== "merchant") throw new DshPublicError(401, "UNAUTHENTICATED");
    current();
    if (!browserDshOriginAdmitted(dsh) || !createBrowserIdentitySession(identity, "merchant").configured()) {
      throw new DshPublicError(503, "OWNER_UNAVAILABLE");
    }
    const owner = createBrowserMerchantStoreProfile(identity, dsh, admitted);
    const value = await verifyMerchantPublicLink({ ...scope, dshOrigin: dsh }, async (storeId, _actorId, lifetime) => {
      current();
      return (await owner.read(storeId, lifetime)).value;
    }, signal);
    current();
    return value;
  };
}
