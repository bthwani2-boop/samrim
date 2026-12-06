import { captureJsonRecord, exactJsonKeys } from "@bthwani/http-json";
import { isIdentityActorId } from "@bthwani/identity";
import { catalogPageItems, catalogText } from "./catalog-admission.ts";
import { dshOperations } from "./generated/dsh-operations.ts";
import { DshPublicError } from "./owner-error.ts";
import { privateOwnerRequest } from "./private-owner-request.ts";
import { isDshOperationId, isPublicId } from "./wire-values.ts";

export interface CatalogVertical { id: string; active: boolean; version: number }
export interface CatalogVerticalPage { actorId: string; items: CatalogVertical[]; nextCursor?: string }
export interface CatalogVerticalChange { operationId: string; expectedVersion: number; active: boolean; reason: string }
export interface CatalogVerticalReceipt { actorId: string; operationId: string; vertical: CatalogVertical; replay: boolean }

function parseVertical(value: unknown): CatalogVertical | undefined {
  const item = captureJsonRecord(value);
  if (!item || !exactJsonKeys(item, ["id", "active", "version"]) || !isPublicId(item.id) ||
    typeof item.active !== "boolean" || typeof item.version !== "number" || !Number.isSafeInteger(item.version) || item.version < 1) return;
  return { id: item.id, active: item.active, version: item.version };
}
export function parseCatalogVerticalPage(value: unknown, actor: string, after = ""): CatalogVerticalPage | undefined {
  const v = captureJsonRecord(value);
  if (!isIdentityActorId(actor) || (after !== "" && !isPublicId(after)) ||
      !v || !exactJsonKeys(v, Object.hasOwn(v, "nextCursor") ? ["actorId", "items", "nextCursor"] : ["actorId", "items"]) || v.actorId !== actor) return;
  const page = catalogPageItems(v, after, parseVertical);
  return page && { actorId: actor, ...page };
}
export function prepareCatalogVerticalChange(id: string, input: unknown): CatalogVerticalChange | undefined {
  const v = captureJsonRecord(input);
  if (!isPublicId(id) || !v || !exactJsonKeys(v, ["operationId", "expectedVersion", "active", "reason"]) ||
      !isDshOperationId(v.operationId) ||
      typeof v.expectedVersion !== "number" || !Number.isSafeInteger(v.expectedVersion) || v.expectedVersion < 0 ||
      v.expectedVersion >= Number.MAX_SAFE_INTEGER || typeof v.active !== "boolean" ||
      !catalogText(v.reason, 500)) return;
  return { operationId: v.operationId, expectedVersion: v.expectedVersion, active: v.active, reason: v.reason };
}
export function parseCatalogVerticalReceipt(value: unknown, actor: string, id: string, input: CatalogVerticalChange): CatalogVerticalReceipt | undefined {
  const change = prepareCatalogVerticalChange(id, input);
  const raw = captureJsonRecord(value);
  const vertical = parseVertical(raw?.vertical);
  if (!isIdentityActorId(actor) || !change || !raw || !exactJsonKeys(raw, ["actorId", "operationId", "vertical", "replay"]) ||
    raw.actorId !== actor || raw.operationId !== change.operationId || typeof raw.replay !== "boolean" ||
    !vertical || vertical.id !== id || vertical.active !== change.active || vertical.version !== change.expectedVersion + 1) return;
  return { actorId: actor, operationId: change.operationId, vertical, replay: raw.replay };
}
export async function listOperatorCatalogVerticals(origin: string, actor: string, bearer: string, after?: string, signal?: AbortSignal): Promise<CatalogVerticalPage> {
  if (!isIdentityActorId(actor) || (after !== undefined && !isPublicId(after))) throw new DshPublicError(400, "INVALID_REQUEST");
  const path = dshOperations.listOperatorCatalogVerticals.path;
  const page = parseCatalogVerticalPage(await privateOwnerRequest(origin, after ? path + "?after=" + after : path, bearer, "GET", undefined, signal), actor, after);
  if (!page) throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  return page;
}
export async function changeOperatorCatalogVertical(origin: string, actor: string, id: string, bearer: string, input: CatalogVerticalChange, signal?: AbortSignal): Promise<CatalogVerticalReceipt> {
  const change = prepareCatalogVerticalChange(id, input);
  if (!isIdentityActorId(actor) || !change) throw new DshPublicError(400, "INVALID_REQUEST");
  const path = dshOperations.changeOperatorCatalogVertical.path.replace("{verticalID}", id);
  const receipt = parseCatalogVerticalReceipt(await privateOwnerRequest(origin, path, bearer, "PUT", change, signal), actor, id, change);
  if (!receipt) throw new DshPublicError(502, "OPERATION_RESULT_UNKNOWN");
  return receipt;
}
