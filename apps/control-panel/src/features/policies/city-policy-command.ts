import { type CityStoreOperationalPolicy, type CityStoreOperationalPolicyChange, type CityStoreOperationalPolicyHistoryPage, createBrowserOperatorPolicies, dshDevelopmentBrowserOrigin, isDshSafeVersionCursor, isPublicId, prepareCityStoreOperationalPolicyChange } from "@bthwani/dsh";
import { captureJsonRecord } from "@bthwani/http-json";
import type { BrowserIdentitySession } from "@bthwani/identity";
import { identityDevelopmentBrowserOrigin, isIdentityActorId } from "@bthwani/identity";
import { dshCommandLifetime } from "../command-recovery/dsh-command-settlement.ts";
import { createPendingCommandRecovery } from "../command-recovery/pending-command.ts";
import { reconcilePolicyReceipt } from "./policy-reconciliation.ts";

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
  city: string, session: BrowserIdentitySession, change: CityStoreOperationalPolicyChange, lifetime: ReturnType<typeof dshCommandLifetime>,
): Promise<CommandResult> {
  if (lifetime.scope !== "store-policy" || lifetime.session !== session) return { status: "unknown" };
  if (!validScope(city, session.actorId)) return { status: "rejected" };
  let submitted: Readonly<CityStoreOperationalPolicyChange>;
  try { submitted = prepareCityStoreOperationalPolicyChange(change); }
  catch { return { status: "rejected" }; }
  try {
    const owner = createBrowserOperatorPolicies(identityDevelopmentBrowserOrigin, dshDevelopmentBrowserOrigin, session);
    const result = await reconcilePolicyReceipt(lifetime,
      () => owner.replaceOperational(city, submitted, lifetime.signal),
      async () => {
        const { value, expiresAt } = await owner.operational(city, lifetime.signal);
        return { value: "maxPauseSeconds" in value ? value : null, expiresAt };
      });
    return result.status === "confirmed" ? result : { status: result.status };
  } catch { return { status: "unknown" }; }
}
export async function readCityPolicyHistory(
  city: string, session: BrowserIdentitySession, beforeVersion?: string, signal?: AbortSignal,
): Promise<CityStoreOperationalPolicyHistoryPage> {
  if (!validScope(city, session.actorId) || (beforeVersion !== undefined && !isDshSafeVersionCursor(beforeVersion))) {
    throw new Error("INVALID_HISTORY_SCOPE");
  }
  const lifetime = dshCommandLifetime("store-policy", session, signal);
  lifetime.requireCurrent();
  const { value, expiresAt } = await createBrowserOperatorPolicies(identityDevelopmentBrowserOrigin, dshDevelopmentBrowserOrigin, session).operationalHistory(city, lifetime.signal, 10, beforeVersion);
  lifetime.admit(expiresAt);
  return value;
}
