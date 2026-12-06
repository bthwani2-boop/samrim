import { type CityStoreOperationalPolicy, type CityStoreOperationalPolicyChange, type CityStoreOperationalPolicyHistoryPage, createBrowserOperatorPolicies, isDshSafeVersionCursor, isPublicId, prepareCityStoreOperationalPolicyChange } from "@bthwani/dsh";
import type { BrowserIdentitySession } from "@bthwani/identity";
import { isIdentityActorId } from "@bthwani/identity";
import { createPendingCommandRecovery } from "../command-recovery/pending-command.ts";
import { operatorOwnerOrigins } from "../session/operator-topology.ts";
import { confirmsPolicyReadback, policyLifetime, requestPolicyOwner } from "./policy-owner-web.ts";

type CommandResult =
  | { status: "confirmed"; current: CityStoreOperationalPolicy; replay: boolean; superseded: boolean }
  | { status: "conflict" | "denied" | "rejected" | "unknown" };

function validScope(city: string, actorId: string): boolean {
  return isPublicId(city) && isIdentityActorId(actorId);
}

export type PendingCityPolicy = Readonly<{ cityId: string; change: Readonly<CityStoreOperationalPolicyChange> }>;

function recoveryKey(actorId: string): string {
  if (!isIdentityActorId(actorId)) throw new Error("INVALID_POLICY_RECOVERY_SCOPE");
  return "bthwani:city-operational-policy:pending:" + encodeURIComponent(actorId);
}
function pendingSnapshot(value: unknown): PendingCityPolicy {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("INVALID_PENDING_POLICY");
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) throw new Error("INVALID_PENDING_POLICY");
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(descriptors).length !== 2 ||
      !["cityId", "change"].every(key => Object.hasOwn(descriptors, key) && descriptors[key]?.enumerable &&
        Object.hasOwn(descriptors[key], "value"))) throw new Error("INVALID_PENDING_POLICY");
  const cityId: unknown = descriptors.cityId?.value;
  if (!isPublicId(cityId)) throw new Error("INVALID_PENDING_POLICY");
  return Object.freeze({ cityId, change: prepareCityStoreOperationalPolicyChange(descriptors.change?.value) });
}
export function cityPolicyRecovery(actorId: string) {
  return createPendingCommandRecovery(recoveryKey(actorId), pendingSnapshot);
}

export async function reconcileCityPolicy(
  city: string, session: BrowserIdentitySession, change: CityStoreOperationalPolicyChange, signal?: AbortSignal,
): Promise<CommandResult> {
  if (!validScope(city, session.actorId)) return { status: "rejected" };
  const owner = createBrowserOperatorPolicies(operatorOwnerOrigins.identity, operatorOwnerOrigins.dsh, session);
  const lifetime = policyLifetime(signal);
  let submitted: Readonly<CityStoreOperationalPolicyChange>;
  try { submitted = prepareCityStoreOperationalPolicyChange(change); }
  catch { return { status: "rejected" }; }
  try {
    const reply = await requestPolicyOwner(() => owner.replaceOperational(city, submitted, lifetime));
    if (lifetime.aborted) return { status: "unknown" };
    if (reply.status !== 200) return { status: reply.status === 409 ? "conflict" : reply.status === 400 ? "rejected" : "denied" };
    const result = reply.document;
    const committed = result.policy;
    const verify = await requestPolicyOwner(() => owner.operational(city, lifetime));
    if (verify.status !== 200 || !("maxPauseSeconds" in verify.document)) return { status: "unknown" };
    const current = verify.document;
    if (!confirmsPolicyReadback(committed, current, lifetime)) return { status: "unknown" };
    return { status: "confirmed", current, replay: result.replay, superseded: current.version > committed.version };
  } catch { return { status: "unknown" }; }
}
export async function readCityPolicyHistory(
  city: string, session: BrowserIdentitySession, beforeVersion?: string, signal?: AbortSignal,
): Promise<CityStoreOperationalPolicyHistoryPage> {
  if (!validScope(city, session.actorId) || (beforeVersion !== undefined && !isDshSafeVersionCursor(beforeVersion))) {
    throw new Error("INVALID_HISTORY_SCOPE");
  }
  const lifetime = policyLifetime(signal);
  const reply = await requestPolicyOwner(() => createBrowserOperatorPolicies(operatorOwnerOrigins.identity, operatorOwnerOrigins.dsh, session).operationalHistory(city, lifetime, 10, beforeVersion));
  if (reply.status !== 200 || lifetime.aborted) throw new Error("HISTORY_UNAVAILABLE");
  return reply.document;
}
