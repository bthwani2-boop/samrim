import { browserDshOriginAdmitted, createBrowserMerchantStoreProfile, DshPublicError, getPublicOffer, getPublicStore, isPublicId, type MerchantStoreProfile, publicStorefrontOfferUrl, publicStorefrontUrl } from "@bthwani/dsh";
import { type BrowserIdentitySession, createBrowserIdentitySession, isIdentityActorId } from "@bthwani/identity";

export type MerchantPublicLinkTarget = Readonly<{
  actorId: string;
  storeId: string;
  customerOrigin: string | undefined;
  offer?: Readonly<{ id: string; variantId: string }> | undefined;
}>;

type LinkScope = MerchantPublicLinkTarget & Readonly<{ dshOrigin: string }>;
type ReadProfile<Receipt extends { value: MerchantStoreProfile }> = (storeId: string, actorId: string, signal: AbortSignal) => Promise<Receipt>;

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
export async function verifyMerchantPublicLink<Receipt extends { value: MerchantStoreProfile }>(input: LinkScope, readProfile: ReadProfile<Receipt>, signal: AbortSignal): Promise<Omit<Receipt, "value"> & { value: string }> {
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
  const { value: profile, ...evidence } = await readProfile(scope.storeId, scope.actorId, signal);
  signal.throwIfAborted();
  if (profile.actorId !== scope.actorId || profile.storeId !== scope.storeId || !profile.published) {
    throw new Error("Merchant Store publication not verified");
  }
  return { ...evidence, value: link };
}

export function createBrowserMerchantPublicLink(identity: string, dsh: string, admitted: BrowserIdentitySession) {
  return async (input: MerchantPublicLinkTarget, signal: AbortSignal, current: (expiresAt?: number) => void) => {
    const scope = captureMerchantPublicLinkTarget(input);
    requireTarget(scope);
    if (admitted.actorId !== scope.actorId || admitted.role !== "merchant") throw new DshPublicError(401, "UNAUTHENTICATED");
    current();
    if (!browserDshOriginAdmitted(dsh) || !createBrowserIdentitySession(identity, "merchant").configured()) {
      throw new DshPublicError(503, "OWNER_UNAVAILABLE");
    }
    const owner = createBrowserMerchantStoreProfile(identity, dsh, admitted);
    const receipt = await verifyMerchantPublicLink({ ...scope, dshOrigin: dsh }, (storeId, _actorId, lifetime) => {
      current();
      return owner.read(storeId, lifetime);
    }, signal);
    current(receipt.expiresAt);
    return receipt;
  };
}
