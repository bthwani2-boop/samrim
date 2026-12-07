import { captureJsonArray, captureJsonRecord, exactJsonKeys } from "@bthwani/http-json";
import { isIdentityActorId, isIdentityCredential } from "@bthwani/identity";
import { dshOperations } from "./generated/dsh-operations.ts";
import { isIsolatedDshOrigin } from "./owner-endpoint.ts";
import { DshPublicError } from "./owner-error.ts";
import { privateOwnerRequest } from "./private-owner-request.ts";
import { isPublicId } from "./wire-values.ts";

export type CustomerCartDirectoryEntry = Readonly<{
  storeId: string;
  storeName: string;
  version: number;
  lineCount: number;
}>;
export type CustomerCartDirectory = Readonly<{
  actorId: string;
  carts: readonly CustomerCartDirectoryEntry[];
  nextCursor?: string;
}>;

const pageLimit = 20;
// Twenty 120-scalar Store names and 64-character IDs, including JSON
// escapes, cursor, actor and envelope, fit within this owner wire ceiling.
export const customerCartDirectoryMaxBytes = 64 * 1024;
function positiveInteger(value: unknown, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= max;
}
function invalid(): never {
  throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
}

function admitEntry(raw: unknown, previous: string): CustomerCartDirectoryEntry {
  const value = captureJsonRecord(raw);
  if (!value || !exactJsonKeys(value, ["storeId", "storeName", "version", "lineCount"])) return invalid();
  const { storeId: id, storeName, version, lineCount } = value;
  if (!isPublicId(id) || id <= previous || typeof storeName !== "string" ||
      [...storeName].length > 120 || /\p{Cs}/u.test(storeName) ||
      !positiveInteger(version) || !positiveInteger(lineCount, pageLimit)) return invalid();
  return Object.freeze({ storeId: id, storeName, version, lineCount });
}

export function parseCustomerCartDirectory(raw: unknown, actor: string, after = ""): CustomerCartDirectory {
  const value = captureJsonRecord(raw);
  if (!isIdentityActorId(actor) || (after !== "" && !isPublicId(after)) || !value) return invalid();
  const hasCursor = Object.hasOwn(value, "nextCursor");
  if (!exactJsonKeys(value, hasCursor ? ["actorId", "carts", "nextCursor"] : ["actorId", "carts"]) ||
      value.actorId !== actor) return invalid();
  const rows = captureJsonArray(value.carts, pageLimit);
  if (!rows) return invalid();
  const carts: CustomerCartDirectoryEntry[] = [];
  let previous = after;
  for (const raw of rows) {
    const entry = admitEntry(raw, previous);
    carts.push(entry);
    previous = entry.storeId;
  }
  if (hasCursor && (carts.length !== pageLimit || value.nextCursor !== previous)) return invalid();
  return Object.freeze({ actorId: actor, carts: Object.freeze(carts), ...(hasCursor ? { nextCursor: previous } : {}) });
}

export async function listCurrentCustomerCarts(
  origin: string, bearer: string, actor: string, after?: string, signal?: AbortSignal,
): Promise<CustomerCartDirectory> {
  if (!isIdentityCredential(bearer) || !isIdentityActorId(actor)) {
    throw new DshPublicError(401, "UNAUTHENTICATED");
  }
  if (after !== undefined && !isPublicId(after)) throw new DshPublicError(400, "INVALID_REQUEST");
  if (!isIsolatedDshOrigin(origin)) throw new DshPublicError(503, "OWNER_UNAVAILABLE");
  const operation = dshOperations.listCurrentCustomerCarts;
  const path = after === undefined ? operation.path : `${operation.path}?after=${after}`;
  const value = await privateOwnerRequest(origin, path, bearer, operation.method, undefined, signal, [200], customerCartDirectoryMaxBytes);
  if (signal?.aborted) throw new DshPublicError(0, "OWNER_RESPONSE_STALE");
  return parseCustomerCartDirectory(value, actor, after);
}
