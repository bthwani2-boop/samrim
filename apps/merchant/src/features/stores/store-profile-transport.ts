import { changeMerchantStoreProfile, DshPublicError, getMerchantStoreProfile, isPublicId, type MerchantStoreProfile, type MerchantStoreProfileChange, type MerchantStoreProfileResult, prepareMerchantStoreProfileChange } from "@bthwani/dsh";
import { Platform } from "react-native";
import { withNativeMerchantSession } from "../access/admission-transport";
import type { MerchantSession } from "../access/entry-access.ts";
import { directMerchantStoreProfile, readBrowserMerchantPublicLink, readBrowserStoreProfile } from "../access/merchant-owner-web.ts";
import { type MerchantPublicLinkTarget, verifyMerchantPublicLink } from "./merchant-public-link-proof.ts";

function requireScope(storeId: string, actorId: string) {
  if (!isPublicId(storeId) || !actorId) throw new DshPublicError(400, "INVALID_STORE_PROFILE");
}

export async function readStoreProfile(
  storeId: string, actorId: string, signal: AbortSignal, session?: MerchantSession,
): Promise<MerchantStoreProfile> {
  requireScope(storeId, actorId);
  signal.throwIfAborted();
  if (Platform.OS !== "web") {
    return withNativeMerchantSession(signal, (bearer, origin) =>
      getMerchantStoreProfile(origin, storeId, actorId, bearer, signal), actorId);
  }
  return readBrowserStoreProfile(storeId, actorId, signal, session);
}

export async function readMerchantPublicLink(
  scope: MerchantPublicLinkTarget, signal: AbortSignal, session?: MerchantSession,
): Promise<string> {
  requireScope(scope.storeId, scope.actorId);
  signal.throwIfAborted();
  if (Platform.OS === "web") return readBrowserMerchantPublicLink(scope, signal, session);
  return withNativeMerchantSession(signal, (bearer, origin) =>
    verifyMerchantPublicLink({ ...scope, dshOrigin: origin },
      (storeId, actorId, lifetime) => getMerchantStoreProfile(origin, storeId, actorId, bearer, lifetime), signal), scope.actorId);
}

export async function saveStoreProfile(
  storeId: string, actorId: string, change: MerchantStoreProfileChange, signal: AbortSignal, session?: MerchantSession,
): Promise<MerchantStoreProfileResult> {
  requireScope(storeId, actorId);
  const command = prepareMerchantStoreProfileChange(change);
  signal.throwIfAborted();
  if (Platform.OS !== "web") {
    return withNativeMerchantSession(signal, (bearer, origin) =>
      changeMerchantStoreProfile(origin, storeId, actorId, bearer, command, signal), actorId, true);
  }
  return (await directMerchantStoreProfile(actorId, session).save(storeId, command, signal)).value;
}
