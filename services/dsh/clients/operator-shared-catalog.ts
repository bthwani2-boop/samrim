import { isIdentityActorId } from "@bthwani/identity";
import { DshPublicError, isPublicId } from "./client-core.ts";
import { dshOperations } from "./generated/dsh-operations.ts";
import { exactOwnerKeys, ownerList, ownerRecord } from "./owner-data.ts";
import { privateOwnerRequest } from "./private-owner-request.ts";

type SharedProduct = Readonly<{ id: string; name: string; active: boolean }>;
export type SharedCatalogProductPage = Readonly<{ actorId: string; verticalId: string; items: SharedProduct[]; nextCursor?: string }>;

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
      typeof row.name !== "string" || row.name.length === 0 || [...row.name].length > 160 ||
      /^\p{White_Space}|\p{White_Space}$|[\p{Cc}\p{Cs}]/u.test(row.name) || typeof row.active !== "boolean") {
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
