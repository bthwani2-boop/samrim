import { captureJsonRecord, exactJsonKeys } from "@bthwani/http-json";
import { isIdentityActorId } from "@bthwani/identity";
import { DshPublicError } from "./owner-error.ts";
import { isDshOperationId, isPublicId } from "./wire-values.ts";
import { dshOperations } from "./generated/dsh-operations.ts";
import { catalogPageItems, catalogText } from "./catalog-admission.ts";
import { privateOwnerRequest } from "./private-owner-request.ts";

type SharedProduct = Readonly<{ id: string; name: string; active: boolean }>;
export type SharedCatalogProductPage = Readonly<{ actorId: string; verticalId: string; items: SharedProduct[]; nextCursor?: string }>;
export type SharedCatalogDraftChange = Readonly<{ operationId: string; name: string; reason: string }>;
export type SharedCatalogDraftReceipt = Readonly<{
  actorId: string; verticalId: string; operationId: string; productId: string; variantId: string; name: string; replay: boolean;
}>;

export function parseSharedCatalogProductPage(value: unknown, actorId: string, verticalId: string, after: string): SharedCatalogProductPage {
  const page = captureJsonRecord(value);
  if (!page || page.actorId !== actorId || page.verticalId !== verticalId ||
    !exactJsonKeys(page, Object.hasOwn(page, "nextCursor") ? ["actorId", "verticalId", "items", "nextCursor"] : ["actorId", "verticalId", "items"])) {
    throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  }
  const admitted = catalogPageItems(page, after, raw => {
    const row = captureJsonRecord(raw);
    if (!row || !exactJsonKeys(row, ["id", "name", "active"]) || !isPublicId(row.id) ||
      !catalogText(row.name, 160) || typeof row.active !== "boolean") return;
    return { id: row.id, name: row.name, active: row.active };
  });
  if (!admitted) throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  return { actorId, verticalId, ...admitted };
}

export async function listOperatorSharedCatalogProducts(origin: string, actorId: string, verticalId: string, bearer: string, after?: string, signal?: AbortSignal): Promise<SharedCatalogProductPage> {
  if (!isIdentityActorId(actorId) || !isPublicId(verticalId) || (after !== undefined && !isPublicId(after))) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  const path = dshOperations.listOperatorSharedCatalogProducts.path.replace("{verticalID}", verticalId);
  const value = await privateOwnerRequest(origin, after ? `${path}?after=${after}` : path, bearer, "GET", undefined, signal);
  return parseSharedCatalogProductPage(value, actorId, verticalId, after ?? "");
}

export function prepareSharedCatalogDraftChange(verticalId: string, input: unknown): SharedCatalogDraftChange | undefined {
  const value = captureJsonRecord(input);
  if (!isPublicId(verticalId) || !value || !exactJsonKeys(value, ["operationId", "name", "reason"]) ||
    !isDshOperationId(value.operationId) ||
    !catalogText(value.name, 160) || !catalogText(value.reason, 500)) return;
  return { operationId: value.operationId, name: value.name, reason: value.reason };
}

export function parseSharedCatalogDraftReceipt(value: unknown, actorId: string, verticalId: string, input: SharedCatalogDraftChange): SharedCatalogDraftReceipt | undefined {
  const change = prepareSharedCatalogDraftChange(verticalId, input);
  const receipt = captureJsonRecord(value);
  if (!isIdentityActorId(actorId) || !change || !receipt ||
    !exactJsonKeys(receipt, ["actorId", "verticalId", "operationId", "productId", "variantId", "name", "replay"]) ||
    receipt.actorId !== actorId || receipt.verticalId !== verticalId || receipt.operationId !== change.operationId ||
    receipt.name !== change.name || !isPublicId(receipt.productId) || !isPublicId(receipt.variantId) || typeof receipt.replay !== "boolean") return;
  return { actorId, verticalId, operationId: change.operationId, productId: receipt.productId,
    variantId: receipt.variantId, name: change.name, replay: receipt.replay };
}

export async function createOperatorSharedCatalogDraft(origin: string, actorId: string, verticalId: string, bearer: string, input: SharedCatalogDraftChange, signal?: AbortSignal): Promise<SharedCatalogDraftReceipt> {
  const change = prepareSharedCatalogDraftChange(verticalId, input);
  if (!isIdentityActorId(actorId) || !change) throw new DshPublicError(400, "INVALID_REQUEST");
  const path = dshOperations.createOperatorSharedCatalogDraft.path.replace("{verticalID}", verticalId);
  const receipt = parseSharedCatalogDraftReceipt(await privateOwnerRequest(origin, path, bearer, "POST", change, signal), actorId, verticalId, change);
  if (!receipt) throw new DshPublicError(502, "OPERATION_RESULT_UNKNOWN");
  return receipt;
}
