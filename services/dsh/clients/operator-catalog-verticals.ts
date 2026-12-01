import { isIdentityActorId } from "@bthwani/identity";
import { DshPublicError } from "./client-core.ts";
import { dshOperations } from "./generated/dsh-operations.ts";
import { exactOwnerKeys, ownerList, ownerRecord } from "./owner-data.ts";
import { privateOwnerRequest } from "./private-owner-request.ts";
import { isPublicId } from "./public-discovery.ts";

export interface CatalogVertical { id: string; active: boolean }
export interface CatalogVerticalPage { actorId: string; items: CatalogVertical[]; nextCursor?: string }

export function parseCatalogVerticalPage(value: unknown, actor: string, after = ""): CatalogVerticalPage | undefined {
  const v = ownerRecord(value);
  if (!isIdentityActorId(actor) || (after !== "" && !isPublicId(after)) ||
      !v || !exactOwnerKeys(v, Object.hasOwn(v, "nextCursor") ? ["actorId", "items", "nextCursor"] : ["actorId", "items"]) || v.actorId !== actor) return;
  const list = ownerList(v.items, 20);
  if (!list) return;
  const items: CatalogVertical[] = [];
  let previous = after;
  for (const raw of list) {
    const item = ownerRecord(raw);
    if (!item || !exactOwnerKeys(item, ["id", "active"]) || !isPublicId(item.id) ||
        item.id <= previous || typeof item.active !== "boolean") return;
    items.push({ id: item.id, active: item.active });
    previous = item.id;
  }
  if (Object.hasOwn(v, "nextCursor") && (items.length !== 20 || v.nextCursor !== previous)) return;
  return { actorId: actor, items, ...(typeof v.nextCursor === "string" ? { nextCursor: v.nextCursor } : {}) };
}

export async function listOperatorCatalogVerticals(origin: string, actor: string, bearer: string, after?: string, signal?: AbortSignal): Promise<CatalogVerticalPage> {
  if (!isIdentityActorId(actor) || (after !== undefined && !isPublicId(after))) throw new DshPublicError(400, "INVALID_REQUEST");
  const path = dshOperations.listOperatorCatalogVerticals.path;
  const page = parseCatalogVerticalPage(await privateOwnerRequest(origin, after ? path + "?after=" + after : path, bearer, "GET", undefined, signal), actor, after);
  if (!page) throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  return page;
}
