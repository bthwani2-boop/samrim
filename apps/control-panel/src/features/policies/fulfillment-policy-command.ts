import { type CityFulfillmentPolicy, type CityFulfillmentPolicyChange, type CityFulfillmentRelation, createBrowserOperatorPolicies, isPublicId, prepareCityFulfillmentPolicyChange } from "@bthwani/dsh";
import type { BrowserIdentitySession } from "@bthwani/identity";
import { isIdentityActorId } from "@bthwani/identity";
import { createPendingCommandRecovery } from "../command-recovery/pending-command.ts";
import { operatorOwnerOrigins } from "../session/operator-topology.ts";
import { confirmsPolicyReadback, policyLifetime, policyRefusal } from "./policy-reconciliation.ts";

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

export function fulfillmentPolicyRecovery(city: string, relation: CityFulfillmentRelation, actor: string) {
  return createPendingCommandRecovery(key(city, relation, actor), prepareCityFulfillmentPolicyChange);
}

export async function readFulfillmentPolicy(city: string, relation: CityFulfillmentRelation, session: BrowserIdentitySession,
  signal?: AbortSignal): Promise<CityFulfillmentPolicy> {
  assertScope(city, relation, session.actorId);
  const lifetime = policyLifetime(signal);
  const { value } = await createBrowserOperatorPolicies(operatorOwnerOrigins.identity, operatorOwnerOrigins.dsh, session).fulfillment(city, relation, lifetime);
  if (lifetime.aborted) throw new Error("FULFILLMENT_POLICY_UNAVAILABLE");
  return value;
}

export async function reconcileFulfillmentPolicy(city: string, relation: CityFulfillmentRelation, session: BrowserIdentitySession,
  change: CityFulfillmentPolicyChange, signal?: AbortSignal): Promise<Outcome> {
  const actor = session.actorId;
  const lifetime = policyLifetime(signal);
  let submitted: CityFulfillmentPolicyChange;
  try { assertScope(city, relation, actor); submitted = prepareCityFulfillmentPolicyChange(change); }
  catch { return { status: "rejected" }; }
  try {
    const owner = createBrowserOperatorPolicies(operatorOwnerOrigins.identity, operatorOwnerOrigins.dsh, session);
    const receipt = await owner.replaceFulfillment(city, relation, submitted, lifetime).then(reply => reply.value, error => policyRefusal(error, lifetime));
    if (typeof receipt === "string") return { status: receipt };
    if (lifetime.aborted) return { status: "unknown" };
    const policy = await readFulfillmentPolicy(city, relation, session, lifetime);
    if (!confirmsPolicyReadback(receipt.policy, policy, lifetime)) return { status: "unknown" };
    return { status: "confirmed", policy, superseded: policy.version > receipt.policy.version };
  } catch { return { status: "unknown" }; }
}
