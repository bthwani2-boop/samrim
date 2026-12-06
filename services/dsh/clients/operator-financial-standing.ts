import { captureJsonRecord } from "@bthwani/http-json";
import { type BrowserIdentitySession, isIdentityActorId, isIdentityCredential } from "@bthwani/identity";
import { dshOperations } from "./generated/dsh-operations.ts";
import { DshPublicError } from "./owner-error.ts";
import { createBrowserDshAccess, privateOwnerRequest } from "./private-owner-request.ts";
import { isStoreRelation, type StoreRelation } from "./store-relation.ts";
import { isPublicId } from "./wire-values.ts";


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
  const record = captureJsonRecord(value, ["actorId", "storeId", "relation", "ownerActorId"]);
  if (!record ||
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
  const { execute, session: admitted } = createBrowserDshAccess(identityOrigin, dshOrigin, session, ["operator"]);
  const actorId = admitted.actorId;
  const operation = "getOperatorStoreFinancialStanding";
  return execute(signal, operation, dshOperations[operation].path.replace("{storeID}", storeId), undefined,
    value => standingFrom(value, actorId, storeId), 4096);
}
