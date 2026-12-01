import { DshPublicError, onlyKeys, validOwnerActorId } from "./client-core.ts";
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
  if (!isPublicId(storeId) || !validOwnerActorId(actorId)) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  if (typeof bearer !== "string" || !/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(bearer)) {
    throw new DshPublicError(401, "UNAUTHENTICATED");
  }
  const { path, method } = dshOperations.getOperatorStoreFinancialStanding;
  const value = await privateOwnerRequest(origin, path.replace("{storeID}", storeId), bearer, method, undefined, signal);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  }
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== 4 || !onlyKeys(record, ["actorId", "storeId", "relation", "ownerActorId"]) ||
    record.actorId !== actorId || record.storeId !== storeId || !validOwnerActorId(record.ownerActorId) ||
    (record.relation !== "DIRECT" && record.relation !== "MARKETPLACE")) {
    throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  }
  return { actorId, storeId, relation: record.relation, ownerActorId: record.ownerActorId };
}
