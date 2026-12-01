import {
  changeMerchantStoreProfile,
  confirmMerchantStoreProfileResult,
  DshPublicError,
  getMerchantStoreProfile,
  type MerchantStoreProfile,
  type MerchantStoreProfileChange,
  type MerchantStoreProfileResult,
  parseMerchantStoreProfile,
  prepareMerchantStoreProfileChange,
} from "@bthwani/dsh";
import { Platform } from "react-native";
import { withNativeMerchantSession } from "../access/admission-transport";
import { requestMerchantOwnerDocument } from "../access/merchant-owner-web.ts";
import { merchantPublicUrl, verifyMerchantPublicLink } from "./merchant-public-link-proof.ts";

function requireScope(storeId: string, actorId: string) {
  if (!/^[a-z0-9-]{1,64}$/u.test(storeId) || !actorId) throw new DshPublicError(400, "INVALID_STORE_PROFILE");
}

export async function readStoreProfile(
  storeId: string, actorId: string, signal: AbortSignal,
): Promise<MerchantStoreProfile> {
  requireScope(storeId, actorId);
  signal.throwIfAborted();
  if (Platform.OS !== "web") {
    return withNativeMerchantSession(signal, (bearer, origin) =>
      getMerchantStoreProfile(origin, storeId, actorId, bearer, signal), actorId);
  }
  const { document } = await requestMerchantOwnerDocument({
    query: new URLSearchParams({ profile: storeId }), actorId, method: "GET", signal, byteLimit: 16 * 1024,
  });
  if (Object.keys(document).length !== 1 || !Object.hasOwn(document, "profile")) {
    throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  }
  return parseMerchantStoreProfile(document.profile, storeId, actorId);
}

export async function readMerchantPublicLink(
  scope: Parameters<typeof verifyMerchantPublicLink>[0], signal: AbortSignal,
): Promise<string> {
  if (Platform.OS !== "web") return verifyMerchantPublicLink(scope, readStoreProfile, signal);
  requireScope(scope.storeId, scope.actorId);
  const link = merchantPublicUrl(scope);
  if (!link) throw new DshPublicError(400, "INVALID_REQUEST");
  const query = new URLSearchParams({ storefront: scope.storeId });
  if (scope.offer) {
    query.set("offer", scope.offer.id);
    query.set("variant", scope.offer.variantId);
  }
  const { document } = await requestMerchantOwnerDocument({
    query, actorId: scope.actorId, method: "GET", signal, byteLimit: 4096,
  });
  if (Object.keys(document).length !== 4 || document.actorId !== scope.actorId || document.storeId !== scope.storeId ||
      document.offerId !== (scope.offer?.id ?? null) || document.variantId !== (scope.offer?.variantId ?? null)) {
    throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  }
  return link;
}

export async function saveStoreProfile(
  storeId: string, actorId: string, change: MerchantStoreProfileChange, signal: AbortSignal,
): Promise<MerchantStoreProfileResult> {
  requireScope(storeId, actorId);
  const command = prepareMerchantStoreProfileChange(change);
  signal.throwIfAborted();
  if (Platform.OS !== "web") {
    return withNativeMerchantSession(signal, (bearer, origin) =>
      changeMerchantStoreProfile(origin, storeId, actorId, bearer, command, signal), actorId, true);
  }
  const { document } = await requestMerchantOwnerDocument({
    query: new URLSearchParams({ profile: storeId }), actorId, method: "PATCH", signal,
    change: command, byteLimit: 16 * 1024,
  });
  return confirmMerchantStoreProfileResult(document, storeId, actorId, command);
}
