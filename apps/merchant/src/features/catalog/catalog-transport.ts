import { attachMerchantSharedVariant, createBrowserMerchantCatalog, createMerchantCatalogDraft, DshPublicError, isPublicId, listMerchantCatalog, listMerchantSharedVariants, type MerchantCatalogDraftChange, type MerchantCatalogDraftEditChange, type MerchantCatalogDraftEditResult, type MerchantCatalogDraftHistoryPage, type MerchantCatalogDraftResult, type MerchantCatalogPage, type MerchantCatalogStatus, type MerchantInventorySummary, type MerchantSharedCatalogPage, type MerchantSharedOfferChange, prepareMerchantCatalogDraft, prepareMerchantCatalogDraftEdit, prepareMerchantCatalogPage, prepareMerchantSharedCatalogPage, prepareMerchantSharedOffer, readMerchantCatalogDraftHistory as readOwnerDraftHistory, readMerchantInventorySummary as readOwnerInventorySummary, updateMerchantCatalogDraft } from "@bthwani/dsh";
import { Platform } from "react-native";
import { withNativeMerchantSession } from "../access/admission-transport";
import { merchantBrowserOrigins } from "../access/browser-owner-configuration.ts";
import { type MerchantSession, requireMerchantBrowserSession } from "../access/entry-access";

/** The private catalog includes drafts; DSH verifies the current Store owner on every page. */
export async function readMerchantCatalogPage(
  storeId: string, actorId: string, signal: AbortSignal,
  options: { limit?: number; cursor?: string; query?: string; status?: MerchantCatalogStatus } = {}, session?: MerchantSession,
): Promise<MerchantCatalogPage> {
  if (signal.aborted) throw new DshPublicError(400, "INVALID_REQUEST");
  const captured = prepareMerchantCatalogPage(actorId, storeId, options);
  if (Platform.OS !== "web") {
    return withNativeMerchantSession("dsh", signal, (bearer, origin) =>
      listMerchantCatalog(origin, storeId, actorId, bearer, { ...captured, signal }), actorId);
  }
  const { identity, dsh } = merchantBrowserOrigins();
  return (await createBrowserMerchantCatalog(identity, dsh, requireMerchantBrowserSession(actorId, session)).list(storeId,signal,captured)).value;
}

/** A lost acknowledgement is unknown: the caller retains one stable operation ID. */
export async function submitMerchantCatalogDraft(
  storeId: string, actorId: string, change: MerchantCatalogDraftChange, signal: AbortSignal, session?: MerchantSession,
): Promise<MerchantCatalogDraftResult> {
  if (!isPublicId(storeId) || !actorId || signal.aborted) {
    throw new DshPublicError(400, "INVALID_STORE_DRAFT");
  }
  const command = prepareMerchantCatalogDraft(change);
  if (Platform.OS !== "web") {
    return withNativeMerchantSession("dsh", signal, (bearer, origin) =>
      createMerchantCatalogDraft(origin, storeId, bearer, command, signal), actorId, true);
  }
  const { identity, dsh } = merchantBrowserOrigins();
  return (await createBrowserMerchantCatalog(identity, dsh, requireMerchantBrowserSession(actorId, session)).create(storeId,command,signal)).value;
}

/** Versioned, idempotent edit of a DSH-owned inactive draft. No new operation key on retry. */
export async function submitMerchantCatalogDraftEdit(
  storeId: string, offerId: string, actorId: string,
  change: MerchantCatalogDraftEditChange, signal: AbortSignal, session?: MerchantSession,
): Promise<MerchantCatalogDraftEditResult> {
  if (!isPublicId(storeId) || !isPublicId(offerId) || !actorId || signal.aborted) {
    throw new DshPublicError(400, "INVALID_STORE_DRAFT");
  }
  const command = prepareMerchantCatalogDraftEdit(change);
  if (Platform.OS !== "web") {
    return withNativeMerchantSession("dsh", signal, (bearer, origin) =>
      updateMerchantCatalogDraft(origin, storeId, offerId, bearer, command, signal), actorId, true);
  }
  const { identity, dsh } = merchantBrowserOrigins();
  return (await createBrowserMerchantCatalog(identity, dsh, requireMerchantBrowserSession(actorId, session)).edit(storeId,offerId,command,signal)).value;
}

/** Complete Store inventory counts, independent of catalog search and pagination. */
export async function readMerchantInventorySummary(
  storeId: string, actorId: string, signal: AbortSignal, session?: MerchantSession,
): Promise<MerchantInventorySummary> {
  if (!isPublicId(storeId) || !actorId || signal.aborted) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  if (Platform.OS !== "web") {
    return withNativeMerchantSession("dsh", signal, (bearer, origin) =>
      readOwnerInventorySummary(origin, storeId, actorId, bearer, signal), actorId);
  }
  const { identity, dsh } = merchantBrowserOrigins();
  return (await createBrowserMerchantCatalog(identity, dsh, requireMerchantBrowserSession(actorId, session)).inventory(storeId,signal)).value;
}

export async function readMerchantCatalogDraftHistory(
  storeId: string, offerId: string, actorId: string, signal: AbortSignal, beforeVersion?: string, session?: MerchantSession,
): Promise<MerchantCatalogDraftHistoryPage> {
  if (!isPublicId(storeId) || !isPublicId(offerId) || !actorId || signal.aborted) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  const limit = 20;
  if (Platform.OS !== "web") {
    return withNativeMerchantSession("dsh", signal, (bearer, origin) =>
      readOwnerDraftHistory(origin, storeId, offerId, actorId, bearer, {
        limit, ...(beforeVersion !== undefined ? { beforeVersion } : {}), signal,
      }), actorId);
  }
  const { identity, dsh } = merchantBrowserOrigins();
  return (await createBrowserMerchantCatalog(identity, dsh, requireMerchantBrowserSession(actorId, session)).history(storeId,offerId,signal,beforeVersion)).value;
}

// Shared catalog operations use the same owner on Web and native.
export async function readMerchantSharedCatalog(storeId: string, actorId: string, signal: AbortSignal,
  options: Parameters<typeof prepareMerchantSharedCatalogPage>[2] = {}, session?: MerchantSession): Promise<MerchantSharedCatalogPage> {
  if (signal.aborted) throw new DshPublicError(400, "INVALID_REQUEST");
  const captured = prepareMerchantSharedCatalogPage(actorId, storeId, options);
  if (Platform.OS === "web") {
    const { identity, dsh } = merchantBrowserOrigins();
    return (await createBrowserMerchantCatalog(identity, dsh, requireMerchantBrowserSession(actorId, session)).shared(storeId,signal,captured)).value;
  }
  return withNativeMerchantSession("dsh", signal, (bearer, origin) =>
    listMerchantSharedVariants(origin, storeId, actorId, bearer, { ...captured, signal }), actorId);
}

export async function submitMerchantSharedOffer(storeId: string, actorId: string, change: MerchantSharedOfferChange,
  signal: AbortSignal, session?: MerchantSession): Promise<MerchantCatalogDraftResult> {
  if (!isPublicId(storeId) || !actorId || signal.aborted) throw new DshPublicError(400, "INVALID_STORE_DRAFT");
  const command = prepareMerchantSharedOffer(change);
  if (Platform.OS === "web") {
    const { identity, dsh } = merchantBrowserOrigins();
    return (await createBrowserMerchantCatalog(identity, dsh, requireMerchantBrowserSession(actorId, session)).attach(storeId,command,signal)).value;
  }
  return withNativeMerchantSession("dsh", signal, (bearer, origin) =>
    attachMerchantSharedVariant(origin, storeId, bearer, command, signal), actorId, true);
}
