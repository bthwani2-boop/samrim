import { isIdentityActorId, isIdentityCredential } from "@bthwani/identity";
import { DshPublicError, onlyKeys } from "./client-core.ts";
import { dshOperations } from "./generated/dsh-operations.ts";
import { privateOwnerRequest } from "./private-owner-request.ts";
import { isPublicId } from "./public-discovery.ts";

export type OperatorStoreFinancialStanding = Readonly<{
  actorId: string;
  storeId: string;
  relation: "DIRECT" | "MARKETPLACE";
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
  const value = await privateOwnerRequest(origin, path.replace("{storeID}", storeId), bearer, method, undefined, signal);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  }
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== 4 || !onlyKeys(record, ["actorId", "storeId", "relation", "ownerActorId"]) ||
    record.actorId !== actorId || record.storeId !== storeId || !isIdentityActorId(record.ownerActorId) ||
    (record.relation !== "DIRECT" && record.relation !== "MARKETPLACE")) {
    throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  }
  return { actorId, storeId, relation: record.relation, ownerActorId: record.ownerActorId };
}
