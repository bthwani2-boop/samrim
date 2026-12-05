import { type BrowserIdentitySession, createBrowserIdentitySession, identitySessionExpiryMilliseconds, isIdentityActorId, isIdentityCredential } from "@bthwani/identity";
/** DSH-owned Merchant Store standing. A projection never grants authority. */
import { DshPublicError, isPublicId, trimOwnerWhitespace } from "./client-core.ts";
import { dshOperations } from "./generated/dsh-operations.ts";
import { exactOwnerKeys, ownerList, ownerRecord } from "./owner-data.ts";
import { browserOwnerRequest, privateOwnerRequest } from "./private-owner-request.ts";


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
  const store = ownerRecord(value);
  if (!store || !exactOwnerKeys(store, ["id", "name", "relation", "published"]) ||
      !isPublicId(store.id) || typeof store.name !== "string" ||
      normalizeMerchantStoreName(store.name) === null || Array.from(store.name).length > 120 ||
      (store.relation !== "MARKETPLACE" && store.relation !== "DIRECT") ||
      typeof store.published !== "boolean") return null;
  return { id: store.id, name: store.name, relation: store.relation, published: store.published };
}

function invalidStanding(): MerchantStandingError {
  return new MerchantStandingError(502, "OWNER_RESPONSE_INVALID");
}

export function standingFrom(body: unknown): MerchantDSHStanding {
  const value = ownerRecord(body);
  if (!value || !exactOwnerKeys(value, ["actorId", "stores"]) || !isIdentityActorId(value.actorId)) {
    throw invalidStanding();
  }
  const rows = ownerList(value.stores, maxStores);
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

/** Same DSH ownership projection, without any app session relay. */
export async function readBrowserMerchantDSHStanding(identityOrigin: string, dshOrigin: string,
  session: BrowserIdentitySession, signal: AbortSignal): Promise<{ value: MerchantDSHStanding; expiresAt: number }> {
  const { actorId, familyId, role, sessionExpiresAt } = session;
  const initialExpiry = identitySessionExpiryMilliseconds(sessionExpiresAt);
  if (!isIdentityActorId(actorId) || role !== "merchant" || initialExpiry === null || initialExpiry <= Date.now()) {
    throw new MerchantStandingError(401, "UNAUTHENTICATED");
  }
  const family = Object.freeze({ actorId, familyId });
  const identity = createBrowserIdentitySession(identityOrigin, "merchant");
  const operation = dshOperations.listCurrentMerchantStores;
  const { grant, expiresAt: grantExpiry } = await identity.authorizeOwner(signal, family, "listCurrentMerchantStores");
  let value: MerchantDSHStanding | undefined;
  let failure: unknown;
  try {
    value = standingFrom(await browserOwnerRequest(dshOrigin, operation.path, grant, operation.method, undefined, signal, maxResponseBytes));
    if (value.actorId !== actorId) { value = undefined; throw invalidStanding(); }
  } catch (error) { failure = error; }
  signal.throwIfAborted();
  const observed = await identity.observe(signal, family);
  signal.throwIfAborted();
  const currentExpiry = observed.session && identitySessionExpiryMilliseconds(observed.session.sessionExpiresAt);
  if (!observed.enabled) throw new MerchantStandingError(503, "OWNER_UNAVAILABLE");
  if (!observed.session || !currentExpiry) throw new MerchantStandingError(401, "UNAUTHENTICATED");
  if (grantExpiry <= Date.now()) throw new MerchantStandingError(503, "OWNER_UNAVAILABLE");
  const expiresAt = Math.min(initialExpiry, currentExpiry);
  if (expiresAt <= Date.now()) throw new MerchantStandingError(401, "UNAUTHENTICATED");
  if (!value) {
    if (failure instanceof DshPublicError) {
      if (failure.code === "OWNER_RESPONSE_STALE" || failure.code === "OWNER_RESPONSE_INVALID") throw new MerchantStandingError(failure.status, failure.code);
      if ([401, 403].includes(failure.status)) throw new MerchantStandingError(failure.status, "STORE_ACCESS_DENIED");
      throw new MerchantStandingError(503, "OWNER_UNAVAILABLE");
    }
    throw failure;
  }
  return { value, expiresAt };
}
