/** DSH-owned Merchant Store standing. A projection never grants authority. */
import { consumeOwnerResponse, endpoint, fetchOwnerHeaders, onlyKeys, readBoundedOwnerJSON, validOwnerActorId } from "./client-core.ts";
import { dshOperations } from "./generated/dsh-operations.ts";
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

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function isStore(value: unknown): value is MerchantOwnedStore {
  const store = record(value);
  return store !== null && Object.keys(store).length === 4 && onlyKeys(store, ["id", "name", "relation", "published"]) &&
    isPublicId(store.id) && typeof store.name === "string" &&
    store.name.trim().length > 0 && Array.from(store.name).length <= 120 &&
    (store.relation === "MARKETPLACE" || store.relation === "DIRECT") &&
    typeof store.published === "boolean";
}

function invalidStanding(): MerchantStandingError {
  return new MerchantStandingError(502, "OWNER_RESPONSE_INVALID");
}

export function standingFrom(body: unknown): MerchantDSHStanding {
  const value = record(body);
  if (!value || Object.keys(value).length !== 2 || !onlyKeys(value, ["actorId", "stores"]) ||
      !validOwnerActorId(value.actorId) || !Array.isArray(value.stores) ||
      value.stores.length > maxStores) {
    throw invalidStanding();
  }
  const stores: MerchantOwnedStore[] = [];
  const ids = new Set<string>();
  for (const store of value.stores) {
    if (!isStore(store) || ids.has(store.id)) throw invalidStanding();
    ids.add(store.id);
    stores.push({ id: store.id, name: store.name, relation: store.relation, published: store.published });
  }
  return { actorId: value.actorId, stores };
}

function assertCurrent(signal?: AbortSignal): void {
  if (signal?.aborted) throw new MerchantStandingError(0, "OWNER_RESPONSE_STALE");
}

export async function readMerchantDSHStanding(origin: string, bearer: string, signal?: AbortSignal): Promise<MerchantDSHStanding> {
  if (typeof bearer !== "string" || !opaqueBearer.test(bearer)) {
    throw new MerchantStandingError(401, "UNAUTHENTICATED");
  }
  let url: URL;
  try {
    url = endpoint(origin, dshOperations.listCurrentMerchantStores.path);
  } catch {
    throw new MerchantStandingError(503, "OWNER_UNAVAILABLE");
  }

  let response: Response;
  try {
    response = await fetchOwnerHeaders(url.href, {
      method: "GET", redirect: "error", cache: "no-store", credentials: "omit",
      signal: signal ?? null,
      headers: { Accept: "application/json", Authorization: "Bearer " + bearer },
    });
  } catch {
    assertCurrent(signal);
    throw new MerchantStandingError(503, "OWNER_UNAVAILABLE");
  }

  return consumeOwnerResponse(response, async () => {
    assertCurrent(signal);
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        throw new MerchantStandingError(response.status, "STORE_ACCESS_DENIED");
      }
      throw new MerchantStandingError(503, "OWNER_UNAVAILABLE");
    }
    if (response.status !== 200) throw invalidStanding();
    let body: unknown;
    try {
      body = await readBoundedOwnerJSON(response, maxResponseBytes, maxResponseBytes, signal, "private-json");
    } catch {
      assertCurrent(signal);
      throw invalidStanding();
    }
    assertCurrent(signal);
    return standingFrom(body);
  });
}
