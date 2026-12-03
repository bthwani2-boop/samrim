import { isIdentityActorId } from "@bthwani/identity";
import { DshPublicError, isPublicId } from "./client-core.ts";
import { dshOperations } from "./generated/dsh-operations.ts";
import { exactOwnerKeys, ownerList, ownerRecord } from "./owner-data.ts";
import { privateOwnerRequest } from "./private-owner-request.ts";

type SharedProduct = Readonly<{ id: string; name: string; active: boolean }>;
export type SharedCatalogProductPage = Readonly<{ actorId: string; verticalId: string; items: SharedProduct[]; nextCursor?: string }>;
export type SharedCatalogDraftChange = Readonly<{ operationId: string; name: string; reason: string }>;
export type SharedCatalogDraftReceipt = Readonly<{
  actorId: string; verticalId: string; operationId: string; productId: string; variantId: string; name: string; replay: boolean;
}>;

function catalogText(value: unknown, maximum: number): value is string {
  return typeof value === "string" && value.length > 0 && [...value].length <= maximum &&
    !/^\p{White_Space}|\p{White_Space}$|[\p{Cc}\p{Cs}]/u.test(value);
}

function parsePage(value: unknown, actorId: string, verticalId: string, after: string): SharedCatalogProductPage {
  const page = ownerRecord(value);
  if (!page || page.actorId !== actorId || page.verticalId !== verticalId ||
    !exactOwnerKeys(page, Object.hasOwn(page, "nextCursor") ? ["actorId", "verticalId", "items", "nextCursor"] : ["actorId", "verticalId", "items"])) {
    throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  }
  const input = ownerList(page.items, 20);
  if (!input) throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  let previous = after;
  const items = input.map(raw => {
    const row = ownerRecord(raw);
    if (!row || !exactOwnerKeys(row, ["id", "name", "active"]) || !isPublicId(row.id) || row.id <= previous ||
      !catalogText(row.name, 160) || typeof row.active !== "boolean") {
      throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
    }
    previous = row.id;
    return { id: row.id, name: row.name, active: row.active };
  });
  if (Object.hasOwn(page, "nextCursor") && (items.length !== 20 || page.nextCursor !== previous)) {
    throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  }
  return { actorId, verticalId, items, ...(typeof page.nextCursor === "string" ? { nextCursor: page.nextCursor } : {}) };
}

export async function listOperatorSharedCatalogProducts(origin: string, actorId: string, verticalId: string, bearer: string, after?: string, signal?: AbortSignal): Promise<SharedCatalogProductPage> {
  if (!isIdentityActorId(actorId) || !isPublicId(verticalId) || (after !== undefined && !isPublicId(after))) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  const path = dshOperations.listOperatorSharedCatalogProducts.path.replace("{verticalID}", verticalId);
  const value = await privateOwnerRequest(origin, after ? `${path}?after=${after}` : path, bearer, "GET", undefined, signal);
  return parsePage(value, actorId, verticalId, after ?? "");
}

export async function createOperatorSharedCatalogDraft(origin: string, actorId: string, verticalId: string, bearer: string, input: SharedCatalogDraftChange, signal?: AbortSignal): Promise<SharedCatalogDraftReceipt> {
  const value = ownerRecord(input);
  if (!isIdentityActorId(actorId) || !isPublicId(verticalId) || !value || !exactOwnerKeys(value, ["operationId", "name", "reason"]) ||
    typeof value.operationId !== "string" || !/^[A-Za-z0-9._-]{8,128}$/u.test(value.operationId) ||
    !catalogText(value.name, 160) || !catalogText(value.reason, 500)) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  const change = { operationId: value.operationId, name: value.name, reason: value.reason };
  const path = dshOperations.createOperatorSharedCatalogDraft.path.replace("{verticalID}", verticalId);
  const receipt = ownerRecord(await privateOwnerRequest(origin, path, bearer, "POST", change, signal));
  if (!receipt || !exactOwnerKeys(receipt, ["actorId", "verticalId", "operationId", "productId", "variantId", "name", "replay"]) ||
    receipt.actorId !== actorId || receipt.verticalId !== verticalId || receipt.operationId !== change.operationId ||
    receipt.name !== change.name || !isPublicId(receipt.productId) || !isPublicId(receipt.variantId) || typeof receipt.replay !== "boolean") {
    throw new DshPublicError(502, "OPERATION_RESULT_UNKNOWN");
  }
  return { actorId, verticalId, operationId: change.operationId, productId: receipt.productId,
    variantId: receipt.variantId, name: change.name, replay: receipt.replay };
}
