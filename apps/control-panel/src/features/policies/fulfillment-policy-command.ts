import { type CityFulfillmentPolicy, type CityFulfillmentPolicyChange, type CityFulfillmentRelation, isCityFulfillmentPolicy, isPublicId, prepareCityFulfillmentPolicyChange } from "@bthwani/dsh";
import { parseJSONDocument } from "@bthwani/http-json";
import type { BrowserIdentitySession } from "@bthwani/identity";
import { isIdentityActorId } from "@bthwani/identity";
import { policyLifetime, policyOwner, policyRecord, requestPolicyOwner } from "./policy-owner-web.ts";

type RecoveryStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type Outcome =
  | { status: "confirmed"; policy: CityFulfillmentPolicy; superseded: boolean }
  | { status: "conflict" | "denied" | "rejected" | "unknown" };

function assertScope(city: string, relation: CityFulfillmentRelation, actor: string): void {
  if (!isPublicId(city) ||
      (relation !== "DIRECT" && relation !== "MARKETPLACE") || !isIdentityActorId(actor)) {
    throw new Error("INVALID_FULFILLMENT_POLICY_SCOPE");
  }
}

function key(city: string, relation: CityFulfillmentRelation, actor: string) {
  assertScope(city, relation, actor);
  return "bthwani:city-fulfillment-policy:pending:" + JSON.stringify([actor, city, relation]);
}

export function readPendingFulfillment(storage: RecoveryStorage, city: string, relation: CityFulfillmentRelation, actor: string) {
  const raw = storage.getItem(key(city, relation, actor));
  return raw === null ? null : prepareCityFulfillmentPolicyChange(parseJSONDocument(raw, "integer"));
}
export function savePendingFulfillment(storage: RecoveryStorage, city: string, relation: CityFulfillmentRelation, actor: string,
  value: CityFulfillmentPolicyChange): CityFulfillmentPolicyChange {
  const next = prepareCityFulfillmentPolicyChange(value);
  const prior = readPendingFulfillment(storage, city, relation, actor);
  if (prior && JSON.stringify(prior) !== JSON.stringify(next)) throw new Error("PENDING_FULFILLMENT_EXISTS");
  storage.setItem(key(city, relation, actor), JSON.stringify(next));
  return next;
}
export function clearPendingFulfillment(storage: RecoveryStorage, city: string, relation: CityFulfillmentRelation, actor: string,
  value: CityFulfillmentPolicyChange) {
  const prior = readPendingFulfillment(storage, city, relation, actor);
  if (!prior || JSON.stringify(prior) !== JSON.stringify(prepareCityFulfillmentPolicyChange(value))) throw new Error("PENDING_FULFILLMENT_CHANGED");
  storage.removeItem(key(city, relation, actor));
}

function matches(policy: CityFulfillmentPolicy, change: CityFulfillmentPolicyChange, actor: string): boolean {
  // DSH canonicalizes order and trims Go's Unicode whitespace domain.
  return policy.version === change.expectedVersion + 1 && policy.changedByActor === actor &&
    policy.reason === change.reason.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "") &&
    policy.allowedModes.length === change.allowedModes.length &&
    policy.allowedModes.every(mode => change.allowedModes.includes(mode));
}

export async function readFulfillmentPolicy(city: string, relation: CityFulfillmentRelation, session: BrowserIdentitySession,
  signal?: AbortSignal): Promise<CityFulfillmentPolicy> {
  assertScope(city, relation, session.actorId);
  const lifetime = policyLifetime(signal);
  const response = await requestPolicyOwner(() => policyOwner(session).fulfillment(city, relation, lifetime));
  if (lifetime.aborted || response.status !== 200 || !isCityFulfillmentPolicy(response.document, city, relation)) {
    throw new Error("FULFILLMENT_POLICY_UNAVAILABLE");
  }
  return response.document;
}

export async function reconcileFulfillmentPolicy(city: string, relation: CityFulfillmentRelation, session: BrowserIdentitySession,
  change: CityFulfillmentPolicyChange, signal?: AbortSignal): Promise<Outcome> {
  const actor = session.actorId;
  const lifetime = policyLifetime(signal);
  const owner = policyOwner(session);
  let submitted: CityFulfillmentPolicyChange;
  try { assertScope(city, relation, actor); submitted = prepareCityFulfillmentPolicyChange(change); }
  catch { return { status: "rejected" }; }
  try {
    const reply = await requestPolicyOwner(() => owner.replaceFulfillment(city, relation, submitted, lifetime));
    if (lifetime.aborted) return { status: "unknown" };
    if (reply.status === 409) return { status: "conflict" };
    if (reply.status === 401 || reply.status === 403) return { status: "denied" };
    if (reply.status === 400) return { status: "rejected" };
    const receipt = reply.document;
    if (!policyRecord(receipt) || Object.keys(receipt).length !== 2 || typeof receipt.replay !== "boolean" ||
      !isCityFulfillmentPolicy(receipt.policy, city, relation) || !matches(receipt.policy, submitted, actor)) return { status: "unknown" };
    const policy = await readFulfillmentPolicy(city, relation, session, lifetime);
    if (lifetime.aborted || policy.version < receipt.policy.version ||
      (policy.version === receipt.policy.version &&
        (!matches(policy, submitted, actor) || policy.updatedAt !== receipt.policy.updatedAt))) return { status: "unknown" };
    return { status: "confirmed", policy, superseded: policy.version > receipt.policy.version };
  } catch { return { status: "unknown" }; }
}
