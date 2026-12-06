import { attachMerchantSharedVariant, createBrowserMerchantCatalog, createBrowserMerchantCatalogImport, createMerchantCatalogDraft, DshPublicError, isPublicId, listMerchantCatalog, listMerchantSharedVariants, type MerchantCatalogDraftChange, type MerchantCatalogDraftEditChange, type MerchantCatalogDraftEditResult, type MerchantCatalogDraftHistoryPage, type MerchantCatalogDraftResult, type MerchantCatalogImportChange, type MerchantCatalogImportResult, type MerchantCatalogPage, type MerchantCatalogStatus, type MerchantInventorySummary, type MerchantSharedCatalogPage, type MerchantSharedOfferChange, merchantCatalogImport, prepareMerchantCatalogDraft, prepareMerchantCatalogDraftEdit, prepareMerchantCatalogImport, prepareMerchantCatalogPage, prepareMerchantSharedCatalogPage, prepareMerchantSharedOffer, readMerchantCatalogDraftHistory as readOwnerDraftHistory, readMerchantInventorySummary as readOwnerInventorySummary, updateMerchantCatalogDraft } from "@bthwani/dsh";
import type { BrowserIdentitySession } from "@bthwani/identity";
import { Platform } from "react-native";
import { withNativeMerchantSession } from "../access/admission-transport";
import { merchantBrowserOrigins } from "../access/browser-owner-configuration";
import { type MerchantSession, merchantSessionRemaining, requireMerchantBrowserSession } from "../access/entry-access";

// One feature-local platform boundary. Each operation continues to use the
// original DSH SDK for its input, authorization, dispatch and result contract.
async function executeCatalogOperation<Client, Value>(
  actorId: string, signal: AbortSignal, session: MerchantSession | undefined, writing: boolean,
  factory: (identity: string, dsh: string, session: BrowserIdentitySession) => Client,
  browser: (client: Client) => Promise<{ value: Value }>,
  native: (bearer: string, origin: string) => Promise<Value>,
): Promise<Value> {
  function current() {
    signal.throwIfAborted();
    if (!session || session.actorId !== actorId || session.role !== "merchant" || merchantSessionRemaining(session) <= 0) {
      throw new DshPublicError(401, "UNAUTHENTICATED");
    }
  }
  current();
  if (Platform.OS === "web") {
    const { identity, dsh } = merchantBrowserOrigins();
    const client = factory(identity, dsh, requireMerchantBrowserSession(actorId, session));
    return (await browser(client)).value;
  }
  return withNativeMerchantSession("dsh", signal, (bearer, origin) => {
    current();
    return native(bearer, origin);
  }, actorId, writing);
}

/** The private catalog includes drafts; DSH verifies the current Store owner on every page. */
export async function readMerchantCatalogPage(
  storeId: string, actorId: string, signal: AbortSignal,
  options: { limit?: number; cursor?: string; query?: string; status?: MerchantCatalogStatus } = {}, session?: MerchantSession,
): Promise<MerchantCatalogPage> {
  if (signal.aborted) throw new DshPublicError(400, "INVALID_REQUEST");
  const captured = prepareMerchantCatalogPage(actorId, storeId, options);
  return executeCatalogOperation(actorId, signal, session, false, createBrowserMerchantCatalog,
    owner => owner.list(storeId, signal, captured),
    (bearer, origin) => listMerchantCatalog(origin, storeId, actorId, bearer, { ...captured, signal }));
}

/** A lost acknowledgement is unknown: the caller retains one stable operation ID. */
export async function submitMerchantCatalogDraft(
  storeId: string, actorId: string, change: MerchantCatalogDraftChange, signal: AbortSignal, session?: MerchantSession,
): Promise<MerchantCatalogDraftResult> {
  if (!isPublicId(storeId) || !actorId || signal.aborted) throw new DshPublicError(400, "INVALID_STORE_DRAFT");
  const command = prepareMerchantCatalogDraft(change);
  return executeCatalogOperation(actorId, signal, session, true, createBrowserMerchantCatalog,
    owner => owner.create(storeId, command, signal),
    (bearer, origin) => createMerchantCatalogDraft(origin, storeId, bearer, command, signal));
}

/** Versioned, idempotent edit of a DSH-owned inactive draft. */
export async function submitMerchantCatalogDraftEdit(
  storeId: string, offerId: string, actorId: string,
  change: MerchantCatalogDraftEditChange, signal: AbortSignal, session?: MerchantSession,
): Promise<MerchantCatalogDraftEditResult> {
  if (!isPublicId(storeId) || !isPublicId(offerId) || !actorId || signal.aborted) throw new DshPublicError(400, "INVALID_STORE_DRAFT");
  const command = prepareMerchantCatalogDraftEdit(change);
  return executeCatalogOperation(actorId, signal, session, true, createBrowserMerchantCatalog,
    owner => owner.edit(storeId, offerId, command, signal),
    (bearer, origin) => updateMerchantCatalogDraft(origin, storeId, offerId, bearer, command, signal));
}

/** Complete Store inventory counts, independent of search and pagination. */
export async function readMerchantInventorySummary(
  storeId: string, actorId: string, signal: AbortSignal, session?: MerchantSession,
): Promise<MerchantInventorySummary> {
  if (!isPublicId(storeId) || !actorId || signal.aborted) throw new DshPublicError(400, "INVALID_REQUEST");
  return executeCatalogOperation(actorId, signal, session, false, createBrowserMerchantCatalog,
    owner => owner.inventory(storeId, signal),
    (bearer, origin) => readOwnerInventorySummary(origin, storeId, actorId, bearer, signal));
}

export async function readMerchantCatalogDraftHistory(
  storeId: string, offerId: string, actorId: string, signal: AbortSignal, beforeVersion?: string, session?: MerchantSession,
): Promise<MerchantCatalogDraftHistoryPage> {
  if (!isPublicId(storeId) || !isPublicId(offerId) || !actorId || signal.aborted) throw new DshPublicError(400, "INVALID_REQUEST");
  return executeCatalogOperation(actorId, signal, session, false, createBrowserMerchantCatalog,
    owner => owner.history(storeId, offerId, signal, beforeVersion),
    (bearer, origin) => readOwnerDraftHistory(origin, storeId, offerId, actorId, bearer, {
      limit: 20, ...(beforeVersion !== undefined ? { beforeVersion } : {}), signal,
    }));
}

export async function readMerchantSharedCatalog(storeId: string, actorId: string, signal: AbortSignal,
  options: Parameters<typeof prepareMerchantSharedCatalogPage>[2] = {}, session?: MerchantSession): Promise<MerchantSharedCatalogPage> {
  if (signal.aborted) throw new DshPublicError(400, "INVALID_REQUEST");
  const captured = prepareMerchantSharedCatalogPage(actorId, storeId, options);
  return executeCatalogOperation(actorId, signal, session, false, createBrowserMerchantCatalog,
    owner => owner.shared(storeId, signal, captured),
    (bearer, origin) => listMerchantSharedVariants(origin, storeId, actorId, bearer, { ...captured, signal }));
}

export async function submitMerchantSharedOffer(storeId: string, actorId: string, change: MerchantSharedOfferChange,
  signal: AbortSignal, session?: MerchantSession): Promise<MerchantCatalogDraftResult> {
  if (!isPublicId(storeId) || !actorId || signal.aborted) throw new DshPublicError(400, "INVALID_STORE_DRAFT");
  const command = prepareMerchantSharedOffer(change);
  return executeCatalogOperation(actorId, signal, session, true, createBrowserMerchantCatalog,
    owner => owner.attach(storeId, command, signal),
    (bearer, origin) => attachMerchantSharedVariant(origin, storeId, bearer, command, signal));
}

type ImportMethod = "GET" | "PUT" | "PATCH";
export async function requestCatalogImport(
  actorId: string, storeId: string, runId: string, method: ImportMethod, signal: AbortSignal,
  change?: MerchantCatalogImportChange, offset = 0, session?: MerchantSession,
): Promise<MerchantCatalogImportResult> {
  const prepared = prepareMerchantCatalogImport(actorId, storeId, runId, method, change, offset);
  return executeCatalogOperation(actorId, signal, session, method !== "GET", createBrowserMerchantCatalogImport,
    owner => owner(storeId, runId, method, signal, prepared.change, offset),
    (bearer, origin) => merchantCatalogImport(origin, actorId, storeId, runId, bearer, method, signal, prepared.change, offset));
}
