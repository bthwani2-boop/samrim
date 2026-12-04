import { attachMerchantSharedVariant, createMerchantCatalogDraft, DshPublicError, isPublicId, listMerchantCatalog, listMerchantSharedVariants, type MerchantCatalogDraftChange, type MerchantCatalogDraftEditChange, type MerchantCatalogDraftEditResult, type MerchantCatalogDraftHistoryPage, type MerchantCatalogDraftResult, type MerchantCatalogPage, type MerchantCatalogStatus, type MerchantInventorySummary, type MerchantSharedCatalogPage, type MerchantSharedOfferChange, parseMerchantCatalogDraftEditResult, parseMerchantCatalogDraftHistory, parseMerchantCatalogDraftResult, parseMerchantCatalogPage, parseMerchantInventorySummary, prepareMerchantCatalogDraft, prepareMerchantCatalogDraftEdit, prepareMerchantCatalogPage, prepareMerchantSharedCatalogPage, prepareMerchantSharedOffer, readMerchantCatalogDraftHistory as readOwnerDraftHistory, readMerchantInventorySummary as readOwnerInventorySummary, updateMerchantCatalogDraft } from "@bthwani/dsh";
import { Platform } from "react-native";
import { withNativeMerchantSession } from "../access/admission-transport";
import { requestMerchantOwnerDocument } from "../access/merchant-owner-web.ts";

const catalogPageByteLimit = 256 * 1024;

/** The private catalog includes drafts; DSH verifies the current Store owner on every page. */
export async function readMerchantCatalogPage(
  storeId: string, actorId: string, signal: AbortSignal,
  options: { limit?: number; cursor?: string; query?: string; status?: MerchantCatalogStatus } = {},
): Promise<MerchantCatalogPage> {
  if (signal.aborted) throw new DshPublicError(400, "INVALID_REQUEST");
  const captured = prepareMerchantCatalogPage(actorId, storeId, options);
  if (Platform.OS !== "web") {
    return withNativeMerchantSession(signal, (bearer, origin) =>
      listMerchantCatalog(origin, storeId, actorId, bearer, { ...captured, signal }), actorId);
  }
  const query = new URLSearchParams({ catalog: storeId });
  if (captured.limit !== undefined) query.set("limit", String(captured.limit));
  if (captured.cursor !== undefined) query.set("cursor", captured.cursor);
  if (captured.query !== undefined) query.set("q", captured.query);
  if (captured.status !== undefined) query.set("status", captured.status);
  const { document } = await requestMerchantOwnerDocument({
    query, actorId, method: "GET", signal, byteLimit: catalogPageByteLimit,
  });
  return parseMerchantCatalogPage(document.catalog, actorId, storeId, captured);
}

/** A lost acknowledgement is unknown: the caller retains one stable operation ID. */
export async function submitMerchantCatalogDraft(
  storeId: string, actorId: string, change: MerchantCatalogDraftChange, signal: AbortSignal,
): Promise<MerchantCatalogDraftResult> {
  if (!isPublicId(storeId) || !actorId || signal.aborted) {
    throw new DshPublicError(400, "INVALID_STORE_DRAFT");
  }
  const command = prepareMerchantCatalogDraft(change);
  if (Platform.OS !== "web") {
    return withNativeMerchantSession(signal, (bearer, origin) =>
      createMerchantCatalogDraft(origin, storeId, bearer, command, signal), actorId, true);
  }
  const { status, document } = await requestMerchantOwnerDocument({
    query: new URLSearchParams({ catalog: storeId }), actorId, method: "POST", signal,
    change: command, acceptedStatuses: [200, 201],
  });
  const draft = parseMerchantCatalogDraftResult(document.draft, storeId, command);
  if (draft.replay !== (status === 200)) throw new DshPublicError(502, "OPERATION_RESULT_UNKNOWN");
  return draft;
}

/** Versioned, idempotent edit of a DSH-owned inactive draft. No new operation key on retry. */
export async function submitMerchantCatalogDraftEdit(
  storeId: string, offerId: string, actorId: string,
  change: MerchantCatalogDraftEditChange, signal: AbortSignal,
): Promise<MerchantCatalogDraftEditResult> {
  if (!isPublicId(storeId) || !isPublicId(offerId) || !actorId || signal.aborted) {
    throw new DshPublicError(400, "INVALID_STORE_DRAFT");
  }
  const command = prepareMerchantCatalogDraftEdit(change);
  if (Platform.OS !== "web") {
    return withNativeMerchantSession(signal, (bearer, origin) =>
      updateMerchantCatalogDraft(origin, storeId, offerId, bearer, command, signal), actorId, true);
  }
  const { document } = await requestMerchantOwnerDocument({
    query: new URLSearchParams({ catalog: storeId, offer: offerId }), actorId, method: "PATCH", signal, change: command,
  });
  return parseMerchantCatalogDraftEditResult(document.edit, storeId, offerId, command);
}

/** Complete Store inventory counts, independent of catalog search and pagination. */
export async function readMerchantInventorySummary(
  storeId: string, actorId: string, signal: AbortSignal,
): Promise<MerchantInventorySummary> {
  if (!isPublicId(storeId) || !actorId || signal.aborted) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  if (Platform.OS !== "web") {
    return withNativeMerchantSession(signal, (bearer, origin) =>
      readOwnerInventorySummary(origin, storeId, actorId, bearer, signal), actorId);
  }
  const { document } = await requestMerchantOwnerDocument({
    query: new URLSearchParams({ inventory: storeId }), actorId, method: "GET", signal,
  });
  return parseMerchantInventorySummary(document.inventory, actorId, storeId);
}

export async function readMerchantCatalogDraftHistory(
  storeId: string, offerId: string, actorId: string, signal: AbortSignal, beforeVersion?: string,
): Promise<MerchantCatalogDraftHistoryPage> {
  if (!isPublicId(storeId) || !isPublicId(offerId) || !actorId || signal.aborted) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  const limit = 20;
  if (Platform.OS !== "web") {
    return withNativeMerchantSession(signal, (bearer, origin) =>
      readOwnerDraftHistory(origin, storeId, offerId, actorId, bearer, {
        limit, ...(beforeVersion !== undefined ? { beforeVersion } : {}), signal,
      }), actorId);
  }
  const query = new URLSearchParams({ draftHistory: storeId, offer: offerId, limit: String(limit) });
  if (beforeVersion !== undefined) query.set("beforeVersion", beforeVersion);
  const { document } = await requestMerchantOwnerDocument({ query, actorId, method: "GET", signal });
  return parseMerchantCatalogDraftHistory(document.draftHistory, actorId, storeId, offerId, limit, beforeVersion);
}

// Shared selection uses direct owner transport only. Browser admission has
// not yet been transferred to the owner, so do not expand the existing BFF.
export async function readMerchantSharedCatalog(storeId: string, actorId: string, signal: AbortSignal,
  options: Parameters<typeof prepareMerchantSharedCatalogPage>[2] = {}): Promise<MerchantSharedCatalogPage> {
  if (Platform.OS === "web") throw new DshPublicError(503, "OWNER_UNAVAILABLE");
  if (signal.aborted) throw new DshPublicError(400, "INVALID_REQUEST");
  const captured = prepareMerchantSharedCatalogPage(actorId, storeId, options);
  return withNativeMerchantSession(signal, (bearer, origin) =>
    listMerchantSharedVariants(origin, storeId, actorId, bearer, { ...captured, signal }), actorId);
}

export async function submitMerchantSharedOffer(storeId: string, actorId: string, change: MerchantSharedOfferChange,
  signal: AbortSignal): Promise<MerchantCatalogDraftResult> {
  if (Platform.OS === "web") throw new DshPublicError(503, "OWNER_UNAVAILABLE");
  if (!isPublicId(storeId) || !actorId || signal.aborted) throw new DshPublicError(400, "INVALID_STORE_DRAFT");
  const command = prepareMerchantSharedOffer(change);
  return withNativeMerchantSession(signal, (bearer, origin) =>
    attachMerchantSharedVariant(origin, storeId, bearer, command, signal), actorId, true);
}
