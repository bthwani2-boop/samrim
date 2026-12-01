import { getPublicStore, type MerchantStoreProfile, publicStorefrontUrl } from "@bthwani/dsh";

type LinkScope = Readonly<{
  actorId: string;
  storeId: string;
  customerOrigin: string | undefined;
  dshOrigin: string;
}>;

type ReadProfile = (storeId: string, actorId: string, signal: AbortSignal) => Promise<MerchantStoreProfile>;

// Public visibility and current Merchant scope are separate facts. The
// authenticated profile read is last, so the action never relies solely on a
// previously rendered Store or an anonymous public response.
export async function verifyMerchantPublicLink(scope: LinkScope, readProfile: ReadProfile, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const link = publicStorefrontUrl(scope.storeId, scope.customerOrigin);
  if (!link || !scope.actorId) throw new Error("Invalid Merchant public link scope");
  const publicStore = await getPublicStore(scope.dshOrigin, scope.storeId, signal);
  signal.throwIfAborted();
  if (publicStore.id !== scope.storeId) throw new Error("Unexpected public Store");
  const profile = await readProfile(scope.storeId, scope.actorId, signal);
  signal.throwIfAborted();
  if (profile.actorId !== scope.actorId || profile.storeId !== scope.storeId || !profile.published) {
    throw new Error("Merchant Store publication not verified");
  }
  return link;
}