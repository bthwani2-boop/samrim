/** DSH-owned Merchant Store standing. A projection never grants authority. */
import { DshPublicError, validOwnerActorId } from "./client-core.ts";
import { dshOperations } from "./generated/dsh-operations.ts";
import { exactOwnerKeys, ownerList, ownerRecord } from "./owner-data.ts";
import { privateOwnerRequest } from "./private-owner-request.ts";
import { isPublicId } from "./public-discovery.ts";

export interface MerchantOwnedStore {
  id: string;
  name: string;
  relation: "MARKETPLACE" | "DIRECT";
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

const opaqueBearer = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const maxStores = 100;
const maxResponseBytes = 262144;

function storeFrom(value: unknown): MerchantOwnedStore {
  const store = ownerRecord(value);
  if (!store || !exactOwnerKeys(store, ["id", "name", "relation", "published"]) ||
      !isPublicId(store.id) || typeof store.name !== "string" ||
      store.name.trim().length === 0 || Array.from(store.name).length > 120 ||
      (store.relation !== "MARKETPLACE" && store.relation !== "DIRECT") ||
      typeof store.published !== "boolean") throw invalidStanding();
  return { id: store.id, name: store.name, relation: store.relation, published: store.published };
}

function invalidStanding(): MerchantStandingError {
  return new MerchantStandingError(502, "OWNER_RESPONSE_INVALID");
}

export function standingFrom(body: unknown): MerchantDSHStanding {
  const value = ownerRecord(body);
  if (!value || !exactOwnerKeys(value, ["actorId", "stores"]) || !validOwnerActorId(value.actorId)) {
    throw invalidStanding();
  }
  const rows = ownerList(value.stores, maxStores);
  if (!rows) throw invalidStanding();
  const stores: MerchantOwnedStore[] = [];
  const ids = new Set<string>();
  for (const row of rows) {
    const store = storeFrom(row);
    if (ids.has(store.id)) throw invalidStanding();
    ids.add(store.id);
    stores.push(store);
  }
  return { actorId: value.actorId, stores };
}

export async function readMerchantDSHStanding(origin: string, bearer: string, signal?: AbortSignal): Promise<MerchantDSHStanding> {
  if (typeof bearer !== "string" || !opaqueBearer.test(bearer)) {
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
