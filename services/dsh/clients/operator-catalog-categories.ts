import { captureJsonRecord, exactJsonKeys } from "@bthwani/http-json";
import { isIdentityActorId } from "@bthwani/identity";
import { catalogPageItems, catalogText } from "./catalog-admission.ts";
import { dshOperations } from "./generated/dsh-operations.ts";
import { DshPublicError } from "./owner-error.ts";
import { privateOwnerRequest } from "./private-owner-request.ts";
import { isDshOperationId, isPublicId } from "./wire-values.ts";


export interface CatalogCategory {
  id: string;
  verticalId: string;
  parentId: string | null;
  name: string;
  active: boolean;
  version: number;
}
export interface CatalogCategoryPage {
  actorId: string;
  verticalId: string;
  items: CatalogCategory[];
  nextCursor?: string;
}
export interface CatalogCategoryChange {
  operationId: string;
  expectedVersion: number;
  parentId: string | null;
  name: string;
  active: boolean;
  reason: string;
}
export interface CatalogCategoryReceipt {
  actorId: string;
  operationId: string;
  category: CatalogCategory;
  replay: boolean;
}

function parseCategory(value: unknown, vertical: string): CatalogCategory | undefined {
  const v = captureJsonRecord(value);
  if (!v || !exactJsonKeys(v, ["id", "verticalId", "parentId", "name", "active", "version"]) ||
      !isPublicId(v.id) || v.verticalId !== vertical ||
      (v.parentId !== null && (!isPublicId(v.parentId) || v.parentId === v.id)) ||
      !catalogText(v.name, 160) || typeof v.active !== "boolean" ||
      typeof v.version !== "number" || !Number.isSafeInteger(v.version) || v.version < 1) return;
  return { id: v.id, verticalId: vertical, parentId: v.parentId, name: v.name, active: v.active, version: v.version };
}

export function parseCatalogCategoryPage(value: unknown, actor: string, vertical: string, after = ""): CatalogCategoryPage | undefined {
  const v = captureJsonRecord(value);
  if (!isIdentityActorId(actor) || !isPublicId(vertical) || (after !== "" && !isPublicId(after)) ||
      !v || !exactJsonKeys(v, Object.hasOwn(v, "nextCursor") ? ["actorId", "verticalId", "items", "nextCursor"] : ["actorId", "verticalId", "items"]) ||
      v.actorId !== actor || v.verticalId !== vertical) return;
  const page = catalogPageItems(v, after, value => parseCategory(value, vertical));
  return page && { actorId: actor, verticalId: vertical, ...page };
}

export function prepareCatalogCategoryChange(id: string, value: unknown): CatalogCategoryChange | undefined {
  const v = captureJsonRecord(value);
  if (!isPublicId(id) || !v || !exactJsonKeys(v, ["operationId", "expectedVersion", "parentId", "name", "active", "reason"]) ||
      !isDshOperationId(v.operationId) ||
      typeof v.expectedVersion !== "number" || !Number.isSafeInteger(v.expectedVersion) ||
      v.expectedVersion < 0 || v.expectedVersion >= Number.MAX_SAFE_INTEGER ||
      (v.parentId !== null && (!isPublicId(v.parentId) || v.parentId === id)) ||
      !catalogText(v.name, 160) || !catalogText(v.reason, 500) || typeof v.active !== "boolean") return;
  return { operationId: v.operationId, expectedVersion: v.expectedVersion, parentId: v.parentId, name: v.name, active: v.active, reason: v.reason };
}

export async function listOperatorCatalogCategories(origin: string, actor: string, vertical: string, bearer: string, after?: string, signal?: AbortSignal): Promise<CatalogCategoryPage> {
  if (!isIdentityActorId(actor) || !isPublicId(vertical) || (after !== undefined && !isPublicId(after))) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  const path = dshOperations.listOperatorCatalogCategories.path.replace("{verticalID}", vertical);
  const raw = await privateOwnerRequest(origin, after ? path + "?after=" + after : path, bearer, "GET", undefined, signal);
  const page = parseCatalogCategoryPage(raw, actor, vertical, after);
  if (!page) throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  return page;
}

/** Native bearer and direct browser-grant transports admit the identical immutable owner result. */
export function parseCatalogCategoryReceipt(value: unknown, actor: string, vertical: string, id: string, input: CatalogCategoryChange): CatalogCategoryReceipt | undefined {
  const change = prepareCatalogCategoryChange(id, input);
  if (!isIdentityActorId(actor) || !isPublicId(vertical) || !change) return;
  const raw = captureJsonRecord(value);
  const category = parseCategory(raw?.category, vertical);
  if (!raw || !exactJsonKeys(raw, ["actorId", "operationId", "category", "replay"]) ||
      raw.actorId !== actor || raw.operationId !== change.operationId || typeof raw.replay !== "boolean" ||
      !category || category.id !== id || category.parentId !== change.parentId || category.name !== change.name ||
      category.active !== change.active || category.version !== change.expectedVersion + 1) return;
  return { actorId: actor, operationId: change.operationId, category, replay: raw.replay };
}

export async function changeOperatorCatalogCategory(origin: string, actor: string, vertical: string, id: string, bearer: string, input: CatalogCategoryChange, signal?: AbortSignal): Promise<CatalogCategoryReceipt> {
  const change = prepareCatalogCategoryChange(id, input);
  if (!isIdentityActorId(actor) || !isPublicId(vertical) || !change) throw new DshPublicError(400, "INVALID_REQUEST");
  const path = dshOperations.changeOperatorCatalogCategory.path.replace("{verticalID}", vertical).replace("{categoryID}", id);
  const receipt = parseCatalogCategoryReceipt(await privateOwnerRequest(origin, path, bearer, "PUT", change, signal), actor, vertical, id, change);
  if (!receipt) throw new DshPublicError(502, "OPERATION_RESULT_UNKNOWN");
  return receipt;
}
