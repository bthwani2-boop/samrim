import { type CityFulfillmentPolicy, type CityFulfillmentPolicyChange, createBrowserOperatorPolicies, dshDevelopmentBrowserOrigin, isPublicId, isStoreRelation, prepareCityFulfillmentPolicyChange, type StoreRelation } from "@bthwani/dsh";
import type { BrowserIdentitySession } from "@bthwani/identity";
import { identityDevelopmentBrowserOrigin, isIdentityActorId } from "@bthwani/identity";
import { createPendingCommandRecovery } from "../command-recovery/pending-command.ts";
import { policyLifetime, reconcilePolicyReceipt } from "./policy-reconciliation.ts";

type Outcome =
  | { status: "confirmed"; policy: CityFulfillmentPolicy; superseded: boolean }
  | { status: "conflict" | "denied" | "rejected" | "unknown" };

function assertScope(city: string, relation: StoreRelation, actor: string): void {
  if (!isPublicId(city) ||
      !isStoreRelation(relation) || !isIdentityActorId(actor)) {
    throw new Error("INVALID_FULFILLMENT_POLICY_SCOPE");
  }
}

function key(city: string, relation: StoreRelation, actor: string) {
  assertScope(city, relation, actor);
  return "bthwani:city-fulfillment-policy:pending:" + JSON.stringify([actor, city, relation]);
}

export function fulfillmentPolicyRecovery(city: string, relation: StoreRelation, actor: string) {
  return createPendingCommandRecovery(key(city, relation, actor), prepareCityFulfillmentPolicyChange);
}

export async function readFulfillmentPolicy(city: string, relation: StoreRelation, session: BrowserIdentitySession,
  signal?: AbortSignal): Promise<CityFulfillmentPolicy> {
  assertScope(city, relation, session.actorId);
  const lifetime = policyLifetime(signal);
  const { value } = await createBrowserOperatorPolicies(identityDevelopmentBrowserOrigin, dshDevelopmentBrowserOrigin, session).fulfillment(city, relation, lifetime);
  if (lifetime.aborted) throw new Error("FULFILLMENT_POLICY_UNAVAILABLE");
  return value;
}

export async function reconcileFulfillmentPolicy(city: string, relation: StoreRelation, session: BrowserIdentitySession,
  change: CityFulfillmentPolicyChange, signal?: AbortSignal): Promise<Outcome> {
  const actor = session.actorId;
  const lifetime = policyLifetime(signal);
  let submitted: CityFulfillmentPolicyChange;
  try { assertScope(city, relation, actor); submitted = prepareCityFulfillmentPolicyChange(change); }
  catch { return { status: "rejected" }; }
  try {
    const owner = createBrowserOperatorPolicies(identityDevelopmentBrowserOrigin, dshDevelopmentBrowserOrigin, session);
    const result = await reconcilePolicyReceipt(lifetime,
      async () => (await owner.replaceFulfillment(city, relation, submitted, lifetime)).value,
      async () => (await owner.fulfillment(city, relation, lifetime)).value);
    return result.status === "confirmed"
      ? { status: "confirmed", policy: result.current, superseded: result.superseded }
      : { status: result.status };
  } catch { return { status: "unknown" }; }
}
