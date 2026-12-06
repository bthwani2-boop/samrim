import { type CityFulfillmentPolicy, type CityFulfillmentPolicyChange, type CityFulfillmentRelation, createBrowserOperatorPolicies, isPublicId, prepareCityFulfillmentPolicyChange } from "@bthwani/dsh";
import type { BrowserIdentitySession } from "@bthwani/identity";
import { isIdentityActorId } from "@bthwani/identity";
import { createPendingCommandRecovery } from "../command-recovery/pending-command.ts";
import { operatorOwnerOrigins } from "../session/operator-topology.ts";
import { confirmsPolicyReadback, policyLifetime, requestPolicyOwner } from "./policy-owner-web.ts";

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
  const response = await requestPolicyOwner(() => createBrowserOperatorPolicies(operatorOwnerOrigins.identity, operatorOwnerOrigins.dsh, session).fulfillment(city, relation, lifetime));
  if (lifetime.aborted || response.status !== 200) {
    throw new Error("FULFILLMENT_POLICY_UNAVAILABLE");
  }
  return response.document;
}

export async function reconcileFulfillmentPolicy(city: string, relation: CityFulfillmentRelation, session: BrowserIdentitySession,
  change: CityFulfillmentPolicyChange, signal?: AbortSignal): Promise<Outcome> {
  const actor = session.actorId;
  const lifetime = policyLifetime(signal);
  const owner = createBrowserOperatorPolicies(operatorOwnerOrigins.identity, operatorOwnerOrigins.dsh, session);
  let submitted: CityFulfillmentPolicyChange;
  try { assertScope(city, relation, actor); submitted = prepareCityFulfillmentPolicyChange(change); }
  catch { return { status: "rejected" }; }
  try {
    const reply = await requestPolicyOwner(() => owner.replaceFulfillment(city, relation, submitted, lifetime));
    if (lifetime.aborted) return { status: "unknown" };
    if (reply.status !== 200) return { status: reply.status === 409 ? "conflict" : reply.status === 400 ? "rejected" : "denied" };
    const receipt = reply.document;
    const policy = await readFulfillmentPolicy(city, relation, session, lifetime);
    if (!confirmsPolicyReadback(receipt.policy, policy, lifetime)) return { status: "unknown" };
    return { status: "confirmed", policy, superseded: policy.version > receipt.policy.version };
  } catch { return { status: "unknown" }; }
}
