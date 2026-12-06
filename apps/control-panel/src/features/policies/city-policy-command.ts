import { type CityStoreOperationalPolicy, type CityStoreOperationalPolicyChange, type CityStoreOperationalPolicyHistoryPage, createBrowserOperatorPolicies, isDshSafeVersionCursor, isPublicId, prepareCityStoreOperationalPolicyChange } from "@bthwani/dsh";
import { captureJsonRecord } from "@bthwani/http-json";
import type { BrowserIdentitySession } from "@bthwani/identity";
import { isIdentityActorId } from "@bthwani/identity";
import { createPendingCommandRecovery } from "../command-recovery/pending-command.ts";
import { operatorOwnerOrigins } from "../session/operator-topology.ts";
import { confirmsPolicyReadback, policyLifetime, policyRefusal } from "./policy-reconciliation.ts";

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
  const fields = captureJsonRecord(value, ["cityId", "change"]);
  if (!fields) throw new Error("INVALID_PENDING_POLICY");
  const cityId = fields.cityId;
  if (!isPublicId(cityId)) throw new Error("INVALID_PENDING_POLICY");
  return Object.freeze({ cityId, change: prepareCityStoreOperationalPolicyChange(fields.change) });
}
export function cityPolicyRecovery(actorId: string) {
  return createPendingCommandRecovery(recoveryKey(actorId), pendingSnapshot);
}

export async function reconcileCityPolicy(
  city: string, session: BrowserIdentitySession, change: CityStoreOperationalPolicyChange, signal?: AbortSignal,
): Promise<CommandResult> {
  if (!validScope(city, session.actorId)) return { status: "rejected" };
  const lifetime = policyLifetime(signal);
  let submitted: Readonly<CityStoreOperationalPolicyChange>;
  try { submitted = prepareCityStoreOperationalPolicyChange(change); }
  catch { return { status: "rejected" }; }
  try {
    const owner = createBrowserOperatorPolicies(operatorOwnerOrigins.identity, operatorOwnerOrigins.dsh, session);
    const result = await owner.replaceOperational(city, submitted, lifetime).then(reply => reply.value, error => policyRefusal(error, lifetime));
    if (typeof result === "string") return { status: result };
    if (lifetime.aborted) return { status: "unknown" };
    const committed = result.policy;
    const { value: current } = await owner.operational(city, lifetime);
    if (!("maxPauseSeconds" in current)) return { status: "unknown" };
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
  const { value } = await createBrowserOperatorPolicies(operatorOwnerOrigins.identity, operatorOwnerOrigins.dsh, session).operationalHistory(city, lifetime, 10, beforeVersion);
  if (lifetime.aborted) throw new Error("HISTORY_UNAVAILABLE");
  return value;
}
