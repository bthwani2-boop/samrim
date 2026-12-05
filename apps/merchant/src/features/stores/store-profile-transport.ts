import { changeMerchantStoreProfile, confirmMerchantStoreProfileResult, DshPublicError, getMerchantStoreProfile, isPublicId, type MerchantStoreProfile, type MerchantStoreProfileChange, type MerchantStoreProfileResult, prepareMerchantStoreProfileChange } from "@bthwani/dsh";
import { Platform } from "react-native";
import { withNativeMerchantSession } from "../access/admission-transport";
import { readBrowserMerchantPublicLink, readBrowserStoreProfile, requestMerchantOwnerDocument } from "../access/merchant-owner-web.ts";
import { verifyMerchantPublicLink } from "./merchant-public-link-proof.ts";

function requireScope(storeId: string, actorId: string) {
  if (!isPublicId(storeId) || !actorId) throw new DshPublicError(400, "INVALID_STORE_PROFILE");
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
  return readBrowserStoreProfile(storeId, actorId, signal);
}

export async function readMerchantPublicLink(
  scope: Parameters<typeof verifyMerchantPublicLink>[0], signal: AbortSignal,
): Promise<string> {
  return Platform.OS === "web" ? readBrowserMerchantPublicLink(scope, signal) : verifyMerchantPublicLink(scope, readStoreProfile, signal);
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
