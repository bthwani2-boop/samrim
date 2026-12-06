import { isStoreRelation, type StoreRelation } from "./store-relation.ts";
import { type BrowserIdentitySession, isIdentityActorId, isIdentityCredential } from "@bthwani/identity";
import { DshPublicError } from "./owner-error.ts";
import { isPublicId, onlyKeys } from "./wire-values.ts";
import { dshOperations } from "./generated/dsh-operations.ts";
import { createBrowserDshAccess, privateOwnerRequest } from "./private-owner-request.ts";


export type OperatorStoreFinancialStanding = Readonly<{
  actorId: string;
  storeId: string;
  relation: StoreRelation;
  ownerActorId: string;
}>;

export async function readOperatorStoreFinancialStanding(
  origin: string, bearer: string, storeId: string, actorId: string, signal?: AbortSignal,
): Promise<OperatorStoreFinancialStanding> {
  if (!isPublicId(storeId) || !isIdentityActorId(actorId)) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  if (!isIdentityCredential(bearer)) {
    throw new DshPublicError(401, "UNAUTHENTICATED");
  }
  const { path, method } = dshOperations.getOperatorStoreFinancialStanding;
  return standingFrom(await privateOwnerRequest(origin, path.replace("{storeID}", storeId), bearer, method, undefined, signal), actorId, storeId);
}

function standingFrom(value: unknown, actorId: string, storeId: string): OperatorStoreFinancialStanding {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  }
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== 4 || !onlyKeys(record, ["actorId", "storeId", "relation", "ownerActorId"]) ||
    record.actorId !== actorId || record.storeId !== storeId || !isIdentityActorId(record.ownerActorId) ||
    !isStoreRelation(record.relation)) {
    throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  }
  return { actorId, storeId, relation: record.relation, ownerActorId: record.ownerActorId };
}

/** The identical Store projection is available to the originating Operator
 * family through the exact Finance grant, without a native credential relay. */
export async function readBrowserOperatorStoreFinancialStanding(identityOrigin: string, dshOrigin: string,
  session: BrowserIdentitySession, storeId: string, signal: AbortSignal) {
  if (!isPublicId(storeId)) throw new DshPublicError(400, "INVALID_REQUEST");
  const actorId = session.actorId;
  const execute = createBrowserDshAccess(identityOrigin, dshOrigin, session, "operator");
  const operation = "getOperatorStoreFinancialStanding";
  return execute(signal, operation, dshOperations[operation].path.replace("{storeID}", storeId), undefined,
    value => standingFrom(value, actorId, storeId), 4096);
}
