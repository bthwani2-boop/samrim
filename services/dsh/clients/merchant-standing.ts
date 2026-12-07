import { captureJsonArray, captureJsonRecord, exactJsonKeys } from "@bthwani/http-json";
import { type BrowserIdentitySession, isIdentityActorId, isIdentityCredential } from "@bthwani/identity";
import { dshOperations } from "./generated/dsh-operations.ts";
/** DSH-owned Merchant Store standing. A projection never grants authority. */
import { DshPublicError } from "./owner-error.ts";
import { createBrowserDshAccess, privateOwnerRequest } from "./private-owner-request.ts";
import { isStoreRelation, type StoreRelation } from "./store-relation.ts";
import { isPublicId, trimOwnerWhitespace } from "./wire-values.ts";


export interface MerchantOwnedStore {
  id: string;
  name: string;
  relation: StoreRelation;
  published: boolean;
}
export interface MerchantDSHStanding {
  actorId: string;
  stores: MerchantOwnedStore[];
}
export class MerchantStandingError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string) {
    super(code);
    this.name = "MerchantStandingError";
    this.status = status;
    this.code = code;
  }
}

const maxStores = 100;
const maxResponseBytes = 262144;

/** Registration normalizes with Go's Unicode White_Space, not JS trim.
 * Reject control characters and non-scalars without altering stored names.
 */
export function normalizeMerchantStoreName(value: unknown): string | null {
  if (typeof value !== "string" || /[\p{Cc}\p{Cs}]/u.test(value)) return null;
  const name = trimOwnerWhitespace(value);
  return name.length > 0 && Array.from(name).length <= 120 ? name : null;
}

/** One exact Store row projection for standing, registration and recovery. */
export function merchantOwnedStoreFrom(value: unknown): MerchantOwnedStore | null {
  const store = captureJsonRecord(value);
  if (!store || !exactJsonKeys(store, ["id", "name", "relation", "published"]) ||
      !isPublicId(store.id) || typeof store.name !== "string" ||
      normalizeMerchantStoreName(store.name) === null || Array.from(store.name).length > 120 ||
      !isStoreRelation(store.relation) ||
      typeof store.published !== "boolean") return null;
  return { id: store.id, name: store.name, relation: store.relation, published: store.published };
}

function invalidStanding(): MerchantStandingError {
  return new MerchantStandingError(502, "OWNER_RESPONSE_INVALID");
}

export function standingFrom(body: unknown): MerchantDSHStanding {
  const value = captureJsonRecord(body);
  if (!value || !exactJsonKeys(value, ["actorId", "stores"]) || !isIdentityActorId(value.actorId)) {
    throw invalidStanding();
  }
  const rows = captureJsonArray(value.stores, maxStores);
  if (!rows) throw invalidStanding();
  const stores: MerchantOwnedStore[] = [];
  const ids = new Set<string>();
  for (const row of rows) {
    const store = merchantOwnedStoreFrom(row);
    if (!store || ids.has(store.id)) throw invalidStanding();
    ids.add(store.id);
    stores.push(store);
  }
  return { actorId: value.actorId, stores };
}

export async function readMerchantDSHStanding(origin: string, bearer: string, signal?: AbortSignal): Promise<MerchantDSHStanding> {
  if (!isIdentityCredential(bearer)) {
    throw new MerchantStandingError(401, "UNAUTHENTICATED");
  }
  const operation = dshOperations.listCurrentMerchantStores;
  let body: unknown;
  try {
    body = await privateOwnerRequest(origin, operation.path, bearer, operation.method, undefined, signal, [200], maxResponseBytes);
  } catch (error) {
    if (!(error instanceof DshPublicError)) throw error;
    if (error.code === "OWNER_RESPONSE_STALE" || error.code === "OWNER_RESPONSE_INVALID") {
      throw new MerchantStandingError(error.status, error.code);
    }
    if (error.status === 401 || error.status === 403) {
      throw new MerchantStandingError(error.status, "STORE_ACCESS_DENIED");
    }
    throw new MerchantStandingError(503, "OWNER_UNAVAILABLE");
  }
  return standingFrom(body);
}

/** The canonical DSH browser lifecycle settles the Store projection against
 * the initiating Merchant family before it can become visible. */
export async function readBrowserMerchantDSHStanding(identityOrigin: string, dshOrigin: string,
  session: BrowserIdentitySession, signal: AbortSignal): Promise<{ value: MerchantDSHStanding; expiresAt: number }> {
  let dispatched = false;
  try {
    const { execute, session: admitted } = createBrowserDshAccess(identityOrigin, dshOrigin, session, ["merchant"]);
    const actorId = admitted.actorId;
    const operation = "listCurrentMerchantStores";
    return await execute(signal, operation, dshOperations[operation].path, undefined, body => {
      const value = standingFrom(body);
      if (value.actorId !== actorId) throw invalidStanding();
      return value;
    }, maxResponseBytes, () => { dispatched = true; });
  } catch (error) {
    if (!(error instanceof DshPublicError)) throw error;
    if (error.code === "OWNER_RESPONSE_STALE" || error.code === "OWNER_RESPONSE_INVALID") {
      throw new MerchantStandingError(error.status, error.code);
    }
    if (dispatched && (error.status === 401 || error.status === 403)) {
      throw new MerchantStandingError(error.status, "STORE_ACCESS_DENIED");
    }
    if (!dispatched && error.status === 401) throw new MerchantStandingError(401, "UNAUTHENTICATED");
    throw new MerchantStandingError(503, "OWNER_UNAVAILABLE");
  }
}
